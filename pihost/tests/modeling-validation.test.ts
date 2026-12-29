import assert from'node:assert/strict';
import{test}from'node:test';
import{mergeDocument,validateDocument,skeleton,normalizeSubmissionPaths}from'../src/domains/modeling/document.ts';
test('modeling document merge treats openapi metadata as an incremental patch',()=>{
 const base={...skeleton('商城','https://shop.test'),info:{title:'商城',version:'0.1.0',description:'保留说明'},paths:{'/orders':{get:{summary:'读取',responses:{'200':{description:'成功'}}}}},components:{schemas:{Order:{type:'object'}}}};
 const meta=mergeDocument(base,{openapi:'3.0.3',info:{version:'0.1.1'}});
 assert.deepEqual(meta.info,{title:'商城',version:'0.1.1',description:'保留说明'});
 assert.deepEqual(Object.keys(meta.paths as object),['/orders']);
 assert.ok((meta.components as any).schemas.Order);
 const next=mergeDocument(meta,{paths:{'/admin':{get:{responses:{'200':{description:'成功'}}}}}});
 assert.deepEqual(Object.keys(next.paths as object).sort(),['/admin','/orders']);
 assert.deepEqual(validateDocument(next,true),[]);
});

test('modeling validation points to the missing response description without discarding content',()=>{
 const document={...skeleton('fixture','http://fixture.test'),paths:{'/health':{get:{
   description:'operation description is not a response description',
   responses:{'200':{content:{'application/json':{schema:{type:'object'}}}},summary:'wrong level'},
 }}}};
 const errors=validateDocument(document);
 assert.ok(errors.some(e=>e.includes('GET /health.responses["200"].description 必须是字符串')));
 assert.ok(errors.some(e=>e.includes('responses["summary"] 键须为 HTTP 状态码')));
 const response=document.paths['/health'].get.responses['200'] as any;
 response.description='成功';delete (document.paths['/health'].get.responses as any).summary;
 assert.deepEqual(validateDocument(document,true),[]);
 assert.ok(response.content['application/json'].schema);
});

test('modeling path normalization recovers common modeler shape mistakes',()=>{
 const target='https://examcoo.com/admin/passport/login';
 const op={summary:'读取',responses:{'200':{description:'成功'}}};
 const stringified=normalizeSubmissionPaths(JSON.stringify({'/':{get:op}}),target);
 assert.deepEqual(Object.keys(stringified.paths),['/']);
 assert.match(stringified.adjustments.join('；'),/JSON 字符串/);
 const nested=normalizeSubmissionPaths({paths:{'/admin/':{get:op}}},target);
 assert.deepEqual(Object.keys(nested.paths),['/admin/']);
 assert.match(nested.adjustments.join('；'),/解包/);
 const sameOrigin=normalizeSubmissionPaths({'https://examcoo.com/admin/login?x=1':{post:op},'/':{get:op}},target);
 assert.deepEqual(Object.keys(sameOrigin.paths).sort(),['/','/admin/login']);
 assert.ok(!Object.keys(sameOrigin.paths).some(k=>k.startsWith('http')));
 const foreign=normalizeSubmissionPaths({'https://other.test/admin':{get:op}},target);
 assert.deepEqual(Object.keys(foreign.paths),['https://other.test/admin']);
 assert.ok(validateDocument({...skeleton('t',target),paths:foreign.paths}).some(e=>e.includes('"https://other.test/admin"')));
 const placeholders=normalizeSubmissionPaths({'':{},paths_placeholder:null,'/':{get:op}},target);
 assert.deepEqual(Object.keys(placeholders.paths),['/']);
 const emptyRoot=normalizeSubmissionPaths({'':{get:op}});
 assert.deepEqual(Object.keys(emptyRoot.paths),['/']);
 const merged=normalizeSubmissionPaths({'':{post:op},'/':{get:op}});
 assert.deepEqual(Object.keys(merged.paths['/'] as object).sort(),['get','post']);
 const emptyItem=normalizeSubmissionPaths({'/orders':null});
 assert.equal(validateDocument({...skeleton('t',target),paths:emptyItem.paths}).some(e=>e.includes('无效路径项："/orders"')),true);
 assert.throws(()=>normalizeSubmissionPaths('not json'),/paths 必须是 JSON 对象/);
 assert.throws(()=>normalizeSubmissionPaths(42),/paths 必须是 JSON 对象/);
 const bad=normalizeSubmissionPaths({bad:{get:op}});
 assert.ok(validateDocument({...skeleton('t',target),paths:bad.paths}).some(e=>e.includes('无效路径项："bad"')));
});
