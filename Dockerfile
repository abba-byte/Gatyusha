ARG NODE_IMAGE=node:22.23.2-bookworm-slim
FROM ${NODE_IMAGE} AS backend-deps
WORKDIR /opt/gatyusha/pihost
ARG DEBIAN_MIRROR=https://deb.debian.org
RUN if command -v node >/dev/null; then node -e "require('fs').writeFileSync('/tmp/build-ca.pem',require('tls').rootCertificates.join('\n'))"; else cp /etc/ssl/certs/ca-certificates.crt /tmp/build-ca.pem; fi \
 && sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem install -y --no-install-recommends ca-certificates python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY pihost/package.json pihost/package-lock.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm ci --registry "$NPM_REGISTRY" --no-audit --no-fund --fetch-retries=1 --fetch-timeout=120000
FROM backend-deps AS backend-check
COPY pihost/ ./
COPY extensions/ /opt/gatyusha/extensions/
RUN npm run typecheck

FROM ${NODE_IMAGE} AS frontend-build
WORKDIR /build/web
ENV NEXT_TELEMETRY_DISABLED=1 HUSKY=0
COPY web/package.json web/package-lock.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm ci --registry "$NPM_REGISTRY" --no-audit --no-fund --fetch-retries=1 --fetch-timeout=120000
COPY web/ ./
COPY docs/user-guide/ /build/docs/user-guide/
COPY pihost/resources/legal/ /build/pihost/resources/legal/
RUN npm run build:static

FROM golang:1.26-bookworm AS network-deps
WORKDIR /build/pihost
ARG DEBIAN_MIRROR=https://deb.debian.org
RUN if command -v node >/dev/null; then node -e "require('fs').writeFileSync('/tmp/build-ca.pem',require('tls').rootCertificates.join('\n'))"; else cp /etc/ssl/certs/ca-certificates.crt /tmp/build-ca.pem; fi \
 && sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem install -y --no-install-recommends curl python3 unzip && rm -rf /var/lib/apt/lists/*
COPY pihost/scripts/go-build-env.sh pihost/scripts/install-network-runtime.sh ./scripts/
ENV GATYUSHA_FRP_DIR=/opt/gatyusha/network GATYUSHA_BUILD_WINDOWS_CONNECTOR=1
ARG GOPROXY=https://goproxy.cn|https://proxy.golang.org|direct
ARG GOSUMDB=sum.golang.org
ENV GOPROXY="$GOPROXY" GOSUMDB="$GOSUMDB" GOMODCACHE=/go/pkg/mod GOCACHE=/root/.cache/go-build
# Keep pinned FRP/Windows assets independent of connector source changes.
RUN GATYUSHA_NETWORK_COMPONENTS=frp sh scripts/install-network-runtime.sh
COPY pihost/network-runtime/go.mod pihost/network-runtime/go.sum ./network-runtime/
RUN . ./scripts/go-build-env.sh && cd network-runtime && go_download_retry go mod download

FROM network-deps AS network-build
COPY pihost/network-runtime/ ./network-runtime/
RUN GATYUSHA_NETWORK_COMPONENTS=connector sh scripts/install-network-runtime.sh

FROM golang:1.26-bookworm AS fingerprint-deps
WORKDIR /build/fingerprint-engine
ARG GOPROXY=https://goproxy.cn|https://proxy.golang.org|direct
ARG GOSUMDB=sum.golang.org
ENV GOPROXY="$GOPROXY" GOSUMDB="$GOSUMDB" GOMODCACHE=/go/pkg/mod GOCACHE=/root/.cache/go-build
COPY pihost/scripts/go-build-env.sh /build/scripts/go-build-env.sh
COPY pihost/fingerprint-engine/go.mod pihost/fingerprint-engine/go.sum ./
RUN . /build/scripts/go-build-env.sh && go_download_retry go mod download

FROM fingerprint-deps AS fingerprint-build
COPY pihost/fingerprint-engine/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /fingerprint-engine .

FROM ${NODE_IMAGE} AS runtime-base
ARG DEBIAN_MIRROR=https://deb.debian.org
RUN if command -v node >/dev/null; then node -e "require('fs').writeFileSync('/tmp/build-ca.pem',require('tls').rootCertificates.join('\n'))"; else cp /etc/ssl/certs/ca-certificates.crt /tmp/build-ca.pem; fi \
 && sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem install -y --no-install-recommends ca-certificates openssl python3 python3-venv curl git tini iproute2 iputils-ping dnsutils netcat-openbsd socat util-linux file unzip zip nmap && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/gatyusha/pihost
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/gatyusha/browsers
# Keep this stage's pinned playwright-core version in sync with pihost/package.json;
# the build fails below if they drift. Installing the browser before app copies
# keeps this layer cached across app/source/version changes.
ARG PLAYWRIGHT_CORE_VERSION=1.64.0-alpha-1790635538000
ARG PLAYWRIGHT_DOWNLOAD_HOST
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN mkdir -p /tmp/playwright-install && cd /tmp/playwright-install \
 && npm init -y >/dev/null \
 && npm install --registry "$NPM_REGISTRY" --no-audit --no-fund --fetch-retries=1 --fetch-timeout=120000 --cache /tmp/playwright-install/.npm "playwright-core@${PLAYWRIGHT_CORE_VERSION}" \
 && PLAYWRIGHT_DOWNLOAD_HOST="$PLAYWRIGHT_DOWNLOAD_HOST" node node_modules/playwright-core/cli.js install --with-deps chromium \
 && cd / && rm -rf /tmp/playwright-install
COPY pihost/requirements-search.txt ./requirements-search.txt
RUN python3 -m venv /opt/gatyusha/search-venv && /opt/gatyusha/search-venv/bin/pip install --no-cache-dir -r requirements-search.txt
ENV GATYUSHA_SEARCH_PYTHON=/opt/gatyusha/search-venv/bin/python
# Shared OCR runtime for all tasks/workers. Keep it outside per-intent workspaces
# so ddddocr/Pillow stay available across intents and container recreations.
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN python3 -m venv /opt/gatyusha/ocr-venv \
 && /opt/gatyusha/ocr-venv/bin/pip install --no-cache-dir --index-url "$PIP_INDEX_URL" pillow ddddocr requests
ENV PATH="/opt/gatyusha/ocr-venv/bin:${PATH}" GATYUSHA_OCR_PYTHON=/opt/gatyusha/ocr-venv/bin/python
RUN SITE=$(/usr/bin/python3 -c 'import sysconfig;print(sysconfig.get_paths()["purelib"])') \
 && VENV_SITE=$(/opt/gatyusha/ocr-venv/bin/python -c 'import sysconfig;print(sysconfig.get_paths()["purelib"])') \
 && mkdir -p "$SITE" \
 && echo "$VENV_SITE" > "$SITE/gatyusha-ocr.pth" \
 && printf 'export PATH="/opt/gatyusha/ocr-venv/bin:$PATH"\nexport GATYUSHA_OCR_PYTHON=/opt/gatyusha/ocr-venv/bin/python\n' > /etc/profile.d/ocr-venv.sh
COPY --from=network-build /opt/gatyusha/network/ /opt/gatyusha/network/
COPY --from=backend-deps /opt/gatyusha/pihost/node_modules/ ./node_modules/
COPY pihost/package.json ./
RUN PLAYWRIGHT_CORE_VERSION="${PLAYWRIGHT_CORE_VERSION}" node -e "const expected=process.env.PLAYWRIGHT_CORE_VERSION;const actual=require('./node_modules/playwright-core/package.json').version;if(actual!==expected){console.error('playwright-core version mismatch: node_modules has '+actual+', Dockerfile PLAYWRIGHT_CORE_VERSION is '+expected);process.exit(1)}"
COPY --from=backend-check /opt/gatyusha/pihost/src/ ./src/
COPY pihost/migrations/ ./migrations/
COPY pihost/builtin-skills/ ./builtin-skills/
COPY pihost/vendor/ ./vendor/
COPY pihost/scripts/ ./scripts/
COPY pihost/runtime/ ./runtime/
COPY android-runtime/ /opt/gatyusha/android-runtime/
COPY windows-runtime/ /opt/gatyusha/windows-runtime/
COPY pihost/resources/legal/ ./resources/legal/
COPY extensions/ /opt/gatyusha/extensions/
COPY docker/ /opt/gatyusha/docker/
COPY LICENSE /opt/gatyusha/LICENSE
COPY THIRD_PARTY_NOTICES.md /opt/gatyusha/THIRD_PARTY_NOTICES.md
ENV NODE_ENV=production GATYUSHA_WEB_DIST=/opt/gatyusha/web GATYUSHA_FRP_DIR=/opt/gatyusha/network GATYUSHA_TOOLS_DIR=/opt/gatyusha/tools
EXPOSE 18887
ENTRYPOINT ["/usr/bin/tini","--","node","/opt/gatyusha/docker/entrypoint.mjs"]
CMD ["node","--import","tsx","src/main.ts"]

FROM runtime-base AS test
RUN apt-get -o Acquire::Retries=2 update && apt-get install -y --no-install-recommends iptables gcc g++ make procps && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=test
ENV GATYUSHA_FINGERPRINT_ENGINE=/opt/gatyusha/test-tools/fingerprint-engine
COPY --from=fingerprint-build /fingerprint-engine /opt/gatyusha/test-tools/fingerprint-engine
COPY --from=network-build /usr/local/go/ /usr/local/go/
COPY pihost/tests/ ./tests/
COPY web/src/ /opt/gatyusha/web/src/
COPY pihost/tsconfig.json ./

FROM runtime-base AS core
ARG GATYUSHA_VERSION=2026.12.24
ARG GATYUSHA_COMMIT=local
LABEL org.opencontainers.image.version=$GATYUSHA_VERSION org.opencontainers.image.revision=$GATYUSHA_COMMIT io.gatyusha.managed-updates="1" io.gatyusha.variant="core"
COPY --from=frontend-build /build/web/out/ /opt/gatyusha/web/

FROM core AS analysis
LABEL io.gatyusha.variant="analysis"
USER root
ARG DEBIAN_MIRROR=https://deb.debian.org
RUN if command -v node >/dev/null; then node -e "require('fs').writeFileSync('/tmp/build-ca.pem',require('tls').rootCertificates.join('\n'))"; else cp /etc/ssl/certs/ca-certificates.crt /tmp/build-ca.pem; fi \
 && sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update && apt-get -o Acquire::https::CaInfo=/tmp/build-ca.pem install -y --no-install-recommends gcc g++ make python3-dev procps && rm -rf /var/lib/apt/lists/*
ARG ANALYSIS_COMPONENTS=rea,js,native,android,protocol
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG PIP_INDEX_URL=https://pypi.org/simple
ARG REVERSE_DOWNLOAD_PREFIX=
RUN GATYUSHA_NPM_REGISTRY="$NPM_REGISTRY" PIP_INDEX_URL="$PIP_INDEX_URL" GATYUSHA_REVERSE_DOWNLOAD_PREFIX="$REVERSE_DOWNLOAD_PREFIX" python3 scripts/install-reverse-runtime.py --components "$ANALYSIS_COMPONENTS"

FROM core AS fingerprints
LABEL io.gatyusha.variant="fingerprints"
COPY --from=fingerprint-build /fingerprint-engine /opt/gatyusha/pihost/vendor/fingerprint/fingerprint-engine
COPY pihost/resources/fingerprints/ /opt/gatyusha/licenses/fingerprints/

FROM analysis AS analysis-fingerprints
LABEL io.gatyusha.variant="analysis-fingerprints"
COPY --from=fingerprint-build /fingerprint-engine /opt/gatyusha/pihost/vendor/fingerprint/fingerprint-engine
COPY pihost/resources/fingerprints/ /opt/gatyusha/licenses/fingerprints/

FROM analysis-fingerprints AS test-analysis
COPY --from=network-build /usr/local/go/ /usr/local/go/
RUN apt-get -o Acquire::Retries=2 update && apt-get install -y --no-install-recommends iptables && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=test GATYUSHA_REVERSE_INTEGRATION=1
COPY pihost/tests/ ./tests/
COPY web/src/ /opt/gatyusha/web/src/
COPY pihost/tsconfig.json ./

# Plain docker build produces the core platform.
FROM core AS default
