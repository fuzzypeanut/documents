FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS authority
WORKDIR /work/components/documents
# The rules for content of other applications are the platform's (PRD 0101).
COPY compat/suite.json /tmp/suite.json
RUN commit="$(node -p "require('/tmp/suite.json').platform.commit")" && \
    git init -q /tmp/platform && \
    git -C /tmp/platform fetch -q --depth 1 https://github.com/fuzzypeanut/fuzzypeanut "$commit" && \
    test "$(git -C /tmp/platform rev-parse FETCH_HEAD)" = "$commit" && \
    git -C /tmp/platform archive FETCH_HEAD components/sdk-typescript/src | tar -x -C /work && \
    rm -rf /tmp/platform
COPY package.json package-lock.json ./
RUN npm ci
COPY src src
COPY vite.authority.config.ts notices.mjs ./
COPY licenses licenses
# The service embeds this bundle, so its image carries the notices the build put at the end of it (notices.mjs).
RUN node node_modules/vite/bin/vite.js build --config vite.authority.config.ts && \
    sed -n '/^\/\*! @license$/,$p' dist-authority/authority.js >dist-authority/notices.txt && \
    grep -q 'prosemirror-model ' dist-authority/notices.txt

FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
ENV CARGO_BUILD_JOBS=4
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
# Embed the locked runtime crate inventory in the stripped binary for Trivy.
RUN cargo install --locked cargo-auditable@0.7.8
WORKDIR /src/components/documents
COPY Cargo.toml Cargo.lock ./
COPY backend backend
COPY --from=authority /work/components/documents/dist-authority/authority.js backend/authority.js
COPY migrations migrations
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo auditable build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-documents" /fp-documents

FROM build AS test
RUN target="$(uname -m)-unknown-linux-musl" && CC=musl-gcc cargo test --target "$target" --locked --release

FROM scratch
COPY LICENSE NOTICE /usr/share/licenses/fp-documents/
COPY --from=authority /work/components/documents/dist-authority/notices.txt /usr/share/licenses/fp-documents/AUTHORITY-NOTICES.txt
COPY --from=build /fp-documents /usr/local/bin/fp-documents
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-documents"]
