# Everything Jett needs, in one image. `docker compose up -d --build` builds and starts it.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY db db
RUN cargo build --release --locked

# What the coordinator reads: the models for sale, their tokenizers, and which country an address is in.
FROM debian:bookworm-slim AS data
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl jq
WORKDIR /jett
COPY models.json .
COPY scripts/fetch-tokenizers.sh scripts/
RUN ./scripts/fetch-tokenizers.sh
# Public domain (PDDL), from iptoasn.com. To update: change the version and the checksum.
ADD --chmod=644 --checksum=sha256:93cc3158038b5ddd3cef52652ba6d7a134ece0496117fae0a3ab6e7b5101815e \
    https://cdn.jsdelivr.net/npm/@ip-location-db/iptoasn-country-mmdb@2.3.2026061719/iptoasn-country.mmdb models/country.mmdb

FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web .
RUN npm run build

# The coordinator and the web app in one container, started by scripts/app.sh.
# The web app reaches the coordinator at 127.0.0.1:8787, its default.
FROM node:22-bookworm-slim
COPY --from=build /src/target/release/jett-coordinator /usr/local/bin/
COPY --from=web /web/.next/standalone /app/web
COPY --from=web /web/.next/static /app/web/.next/static
COPY --from=data /jett/models.json /jett/
COPY --from=data /jett/models /jett/models
COPY scripts/app.sh /usr/local/bin/jett-app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 \
    JETT_ADDR=0.0.0.0:8787 \
    JETT_CATALOG=/jett/models.json JETT_MODELS_DIR=/jett/models
USER node
EXPOSE 3000 8787
CMD ["jett-app"]
