# 빌드 단계: better-sqlite3(네이티브)·pip 패키지를 설치한다. 컴파일러는 여기에만 둔다.
FROM node:20-bookworm-slim AS build

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip ca-certificates build-essential python3-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY ml/requirements.txt ml/
RUN pip3 install --no-cache-dir --break-system-packages --target /opt/pydeps -r ml/requirements.txt

COPY web/package.json web/package-lock.json* web/
RUN cd web && npm install --omit=dev

# 실행 단계: node + python3 만. build-essential·python3-dev·linux-libc-dev 가 빠진다.
FROM node:20-bookworm-slim

# 보안 갱신 반영 + 실행에 안 쓰는 npm/corepack 제거(번들 cross-spawn·tar CVE).
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      python3 ca-certificates libexpat1 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libexpat1)" ge '2.5.0-1+deb12u6' \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=build /opt/pydeps /opt/pydeps
ENV PYTHONPATH=/opt/pydeps

WORKDIR /app

COPY ml/ ml/
COPY web/ web/
COPY --from=build /app/web/node_modules web/node_modules

ENV PORT=3000 \
    DATA_DIR=/app/data

EXPOSE 3000 9100
CMD ["node", "web/server.js"]
