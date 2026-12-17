import copy
import io
import json
from pathlib import Path
import tarfile
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from engine import GO_BUILD_DEFAULTS, Updater, go_build_arguments, prepare_context, replacement_config, version


def source_archive(files):
    output=io.BytesIO()
    with tarfile.open(fileobj=output,mode='w:gz') as archive:
        for name,content in files.items():
            entry=tarfile.TarInfo(name)
            if content is None:
                entry.type=tarfile.SYMTYPE
                entry.linkname='/outside'
                archive.addfile(entry)
            else:
                body=content.encode()
                entry.size=len(body)
                archive.addfile(entry,io.BytesIO(body))
    output.seek(0)
    return output


APP={'Id':'a'*64,'Name':'/fixture-gatyusha-1','Image':'sha256:previous','State':{'Running':True},
 'Config':{'Image':'previous:1','Env':['GATYUSHA_DB_HOST=postgres','GATYUSHA_DB_NAME=gatyusha','GATYUSHA_DB_USER=gatyusha'],
 'Labels':{'com.docker.compose.project':'fixture','io.gatyusha.managed-updates':'1','io.gatyusha.variant':'core','org.opencontainers.image.version':'0.2.0'}},
 'HostConfig':{'Binds':['fixture_runtime:/var/lib/gatyusha'],'PortBindings':{'18887/tcp':[{'HostIp':'127.0.0.1','HostPort':'18887'}]}},
 'Mounts':[{'Type':'volume','Name':'fixture_runtime','Destination':'/var/lib/gatyusha'}],
 'NetworkSettings':{'Networks':{'fixture_default':{'Aliases':['gatyusha','a'*12],'IPAddress':'172.20.0.4'}}}}
DATABASE={'Id':'db','Config':{'Env':['POSTGRES_USER=gatyusha','POSTGRES_DB=gatyusha']}}


class FakeDocker:
    def __init__(self):self.calls=[]
    def containers(self,project,service):
        assert project=='fixture'
        return [copy.deepcopy(APP if service=='gatyusha' else DATABASE)]
    def call(self,method,path,body=None):
        self.calls.append((method,path,body))
        if path.startswith('/images/'):return {'Config':{}}
        if path.startswith('/containers/create'):return {'Id':'new'}
        if path.endswith('/json'):return copy.deepcopy(APP)


class FakeGitHub:
    def latest(self,force=False):return {'tag_name':'v0.2.1','html_url':'https://github.com/abba-byte/Gatyusha/releases/tag/v0.2.1'}
    def source(self,release,target,cancelled):Path(target).touch();return 'b'*40


class FakeBuildDocker(FakeDocker):
    def __init__(self,events=None):
        super().__init__()
        self.events=events if events is not None else [{'stream':'Using the local Docker cache\n'}]
        self.build_request=None
        self.closed=False
    def stream(self,method,path,body=None,headers=None,timeout=None):
        self.build_request={'method':method,'arguments':parse_qs(urlparse(path).query),
                            'body':body.read(),'headers':headers,'timeout':timeout}
        connection=type('Connection',(),{'close':lambda _:setattr(self,'closed',True)})()
        return connection,io.BytesIO(b''.join((json.dumps(event)+'\n').encode() for event in self.events))
    def call(self,method,path,body=None):
        if path.startswith('/images/'):
            return {'Config':{'Labels':{'org.opencontainers.image.version':'0.2.1','org.opencontainers.image.revision':'b'*40}}}
        return super().call(method,path,body)


class EngineTests(unittest.TestCase):
    def make_updater(self,root):
        workspace=Path(root)/'workspace';workspace.mkdir()
        (workspace/'.env').write_text('POSTGRES_PASSWORD=local-fixture\nGATYUSHA_IMAGE=previous:1\nGATYUSHA_PORT=18887\n')
        updater=Updater('fixture',docker=FakeDocker(),github=FakeGitHub(),control=Path(root)/'control',backups=Path(root)/'backups',workspace=workspace,recover=False)
        updater.job={'id':'1'*24,'target':'v0.2.1','current':'0.2.0'}
        return updater

    def test_versions_and_archive_validation(self):
        self.assertGreater(version('v0.10.0'),version('0.2.9'))
        for value in ['../latest','v01.2.3','v1.2.3-beta']:
            with self.assertRaises(ValueError):version(value)
        files={'root/Dockerfile':'FROM fixture','root/pihost/package.json':'{"version":"0.2.1"}'}
        with tempfile.TemporaryDirectory() as root:
            target=Path(root)/'context.tar'
            prepare_context(source_archive(files),target,'v0.2.1')
            with tarfile.open(target) as archive:self.assertEqual(archive.getnames(),['Dockerfile','pihost/package.json'])
            for bad in [{'root/../escape':'bad'},{'root/link':None},{'root/pihost/package.json':'{"version":"0.2.0"}'}]:
                with self.assertRaises(ValueError):prepare_context(source_archive(bad),target,'v0.2.1')

    def test_replacement_preserves_project_ports_runtime_and_network_aliases(self):
        before=copy.deepcopy(APP)
        after=replacement_config(APP,'managed:v0.2.1')
        self.assertEqual(after['Image'],'managed:v0.2.1')
        self.assertEqual(after['HostConfig'],APP['HostConfig'])
        self.assertEqual(after['NetworkingConfig']['EndpointsConfig']['fixture_default']['Aliases'],['gatyusha'])
        self.assertEqual(APP,before)
        defaults={'Env':['DEFAULT=new'],'Labels':{'org.opencontainers.image.version':'0.2.1'}}
        after=replacement_config(APP,'managed:v0.2.1',defaults,{'Env':['DEFAULT=old']})
        self.assertIn('DEFAULT=new',after['Env'])
        self.assertIn('GATYUSHA_DB_USER=gatyusha',after['Env'])
        self.assertEqual(after['Labels']['org.opencontainers.image.version'],'0.2.1')

    def test_backup_must_finish_before_replacement_and_environment_switch(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root);events=[];checks=iter([False,True])
            updater.build=lambda *args:events.append('build')
            updater.prepare=lambda app:next(checks)
            updater.backup=lambda *args:events.append('backup')
            updater.healthy=lambda *args,**kwargs:True
            original=updater.update_environment
            updater.update_environment=lambda image:(events.append('environment'),original(image))
            with patch('engine.time.sleep'):
                updater.run(copy.deepcopy(APP),updater.github.latest())
            self.assertEqual(updater.job['phase'],'completed')
            self.assertEqual(events,['build','backup','environment'])
            self.assertIn('POSTGRES_PASSWORD=local-fixture',(updater.workspace/'.env').read_text())
            self.assertIn('GATYUSHA_IMAGE=gatyusha-update-fixture:v0.2.1-',(updater.workspace/'.env').read_text())
            self.assertEqual((updater.backups/updater.job['id']/'environment').read_text().splitlines()[1],'GATYUSHA_IMAGE=previous:1')

    def test_download_failure_and_cancellation_never_stop_the_application(self):
        for cancel in [False,True]:
            with tempfile.TemporaryDirectory() as root:
                updater=self.make_updater(root)
                if cancel:updater.cancelled.set()
                else:updater.github.source=lambda *args:(_ for _ in ()).throw(RuntimeError('network failed'))
                updater.run(copy.deepcopy(APP),updater.github.latest())
                self.assertEqual(updater.job['phase'],'cancelled' if cancel else 'failed')
                self.assertFalse(updater.docker.calls)

    def test_failure_after_stop_invokes_recovery_and_preserves_the_actual_error(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root);restored=[]
            updater.build=lambda *args:None
            updater.prepare=lambda app:True
            updater.backup=lambda *args:(_ for _ in ()).throw(RuntimeError('disk full'))
            updater.restore=lambda directory:restored.append(directory)
            updater.run(copy.deepcopy(APP),updater.github.latest())
            self.assertEqual(updater.job['phase'],'rolled_back')
            self.assertIn('disk full',updater.job['error'])
            self.assertEqual(len(restored),1)
            self.assertFalse(any('/containers/create' in path for _,path,_ in updater.docker.calls))

    def test_external_database_and_concurrent_updates_are_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root)
            app=copy.deepcopy(APP);app['Config']['Env'].append('GATYUSHA_CONFIG=/custom/config.json')
            with self.assertRaisesRegex(RuntimeError,'external database'):updater.preflight(app)
            custom=copy.deepcopy(APP);custom['Config']['Labels']['com.docker.compose.project.environment_file']='/project/custom.env'
            with self.assertRaisesRegex(RuntimeError,'Custom Compose'):updater.preflight(custom)
            updater.state('building')
            with self.assertRaisesRegex(RuntimeError,'already in progress'):updater.start('v0.2.1')

    def test_go_build_sources_use_only_persistent_project_literals_and_keep_checksum_defaults(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root)
            path=updater.workspace/'.env'
            original=path.read_bytes()
            with patch.dict('engine.os.environ',{'GOPROXY':'https://unrelated-process.invalid','GOSUMDB':'off'}):
                self.assertEqual(go_build_arguments(updater.workspace),GO_BUILD_DEFAULTS)
            self.assertEqual(path.read_bytes(),original)
            path.write_text('POSTGRES_PASSWORD=unrelated-fixture\n'
                            'export GOPROXY = "https://proxy.fixture.invalid|https://backup.fixture.invalid|direct" # sources\n'
                            "GOSUMDB='sum.fixture.invalid+fixture-key https://checksum.fixture.invalid/database' # verifier\n")
            self.assertEqual(go_build_arguments(updater.workspace),{
                'GOPROXY':'https://proxy.fixture.invalid|https://backup.fixture.invalid|direct',
                'GOSUMDB':'sum.fixture.invalid+fixture-key https://checksum.fixture.invalid/database'})
            path.write_text('GOPROXY= # old deployments retain a safe default\nGOSUMDB=""\n')
            self.assertEqual(go_build_arguments(updater.workspace),GO_BUILD_DEFAULTS)

    def test_go_build_configuration_never_executes_shell_or_expands_other_environment(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root)
            path=updater.workspace/'.env'
            literal="https://proxy.fixture.invalid/$(touch should-not-exist)"
            path.write_text("GOPROXY='"+literal+"'\nGOSUMDB=sum.golang.org\n")
            self.assertEqual(go_build_arguments(updater.workspace)['GOPROXY'],literal)
            self.assertFalse((updater.workspace/'should-not-exist').exists())
            for value in ['GOSUMDB=off','GOSUMDB="off" # disabled', 'GOPROXY=${PRIVATE_PROXY}',
                          'GOPROXY="unterminated', 'GOPROXY=first\nGOPROXY=second']:
                path.write_text(value+'\n')
                with self.assertRaises(ValueError):go_build_arguments(updater.workspace)

    def test_build_forwards_local_go_arguments_without_reading_release_environment_or_changing_control_contract(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root)
            path=updater.workspace/'.env'
            path.write_text(path.read_text()+'GOPROXY=https://deployment.fixture.invalid|direct\nGOSUMDB=sum.golang.org\n')
            before=path.read_bytes()
            archive=Path(root)/'release.tar'
            prepare_context(source_archive({'root/Dockerfile':'FROM fixture',
                'root/pihost/package.json':'{"version":"0.2.1"}',
                'root/.env':'GOPROXY=https://release.fixture.invalid\nGOSUMDB=off\n'}),archive,'v0.2.1')
            docker=FakeBuildDocker();updater.docker=docker
            updater.build(archive,'fixture:next','core','b'*40)
            arguments=docker.build_request['arguments']
            self.assertEqual(json.loads(arguments['buildargs'][0]),{
                'GATYUSHA_VERSION':'0.2.1','GATYUSHA_COMMIT':'b'*40,
                'GOPROXY':'https://deployment.fixture.invalid|direct','GOSUMDB':'sum.golang.org'})
            self.assertEqual(arguments['target'],['core'])
            self.assertNotIn('version',arguments,'the existing Docker builder transport remains unchanged')
            self.assertTrue(docker.closed)
            self.assertEqual(path.read_bytes(),before)
            self.assertEqual(updater.status()['repo'],'abba-byte/Gatyusha')
            self.assertTrue(updater.status()['can_apply'])

    def test_legacy_project_go_defaults_are_also_forwarded_to_the_docker_build_api(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root);docker=FakeBuildDocker();updater.docker=docker
            archive=Path(root)/'release.tar';archive.touch()
            updater.build(archive,'fixture:next','fingerprints','b'*40)
            sent=json.loads(docker.build_request['arguments']['buildargs'][0])
            self.assertEqual({key:sent[key] for key in GO_BUILD_DEFAULTS},GO_BUILD_DEFAULTS)
            self.assertNotIn('GOPROXY',updater.job)
            self.assertNotIn('GOSUMDB',updater.job)

    def test_proxy_credentials_do_not_enter_persisted_progress_or_build_errors(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root)
            proxy='https://fixture-user:fixture-secret@proxy.fixture.invalid/cache?access_token=fixture-token'
            (updater.workspace/'.env').write_text('GOPROXY="'+proxy+'"\nGOSUMDB=sum.golang.org\n')
            archive=Path(root)/'release.tar';archive.touch()
            docker=FakeBuildDocker([{'stream':'Fetching '+proxy+'\n'},
                {'error':'GET https://fixture-user:fixture-secret@proxy.fixture.invalid/lookup?access_token=fixture-token: timeout'}])
            updater.docker=docker
            with self.assertRaises(RuntimeError) as caught:updater.build(archive,'fixture:next','core','b'*40)
            persisted=(updater.control/'job.json').read_text()
            for secret in ['fixture-user','fixture-secret','fixture-token']:
                self.assertNotIn(secret,persisted)
                self.assertNotIn(secret,str(caught.exception))
            self.assertIn('proxy.fixture.invalid',persisted)
            self.assertTrue(docker.closed)

    def test_build_cancellation_keeps_its_existing_interrupted_error_semantics(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root);docker=FakeBuildDocker();updater.docker=docker
            archive=Path(root)/'release.tar';archive.touch();updater.cancelled.set()
            with self.assertRaises(InterruptedError):updater.build(archive,'fixture:next','core','b'*40)
            self.assertTrue(docker.closed)


if __name__=='__main__':unittest.main()
