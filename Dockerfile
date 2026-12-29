# Build:  docker build --target app         -t jett-app .     # coordinator and web app together
#         docker build --target coordinator -t jett-coordinator .
#         docker build --target node        -t jett-node .
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY db db
RUN cargo build --release --locked

FROM debian:bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home jett
USER jett

FROM base AS coordinator
COPY --from=build /src/target/release/jett-coordinator /usr/local/bin/
# Mount models.json and the tokenizers at /jett (docker-compose.yml does).
ENV JETT_ADDR=0.0.0.0:8787 \
    JETT_CATALOG=/jett/models.json JETT_MODELS_DIR=/jett/models
EXPOSE 8787
CMD ["jett-coordinator"]

FROM base AS node
COPY --from=build /src/target/release/jett-node /usr/local/bin/
CMD ["jett-node"]

FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web .
RUN npm run build

# The coordinator and the web app in one container, started by scripts/app.sh.
# The web app reaches the coordinator at 127.0.0.1:8787, its default.
FROM node:22-bookworm-slim AS app
COPY --from=build /src/target/release/jett-coordinator /usr/local/bin/
COPY --from=web /web/.next/standalone /app/web
COPY --from=web /web/.next/static /app/web/.next/static
COPY scripts/app.sh /usr/local/bin/jett-app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 \
    JETT_ADDR=0.0.0.0:8787 \
    JETT_CATALOG=/jett/models.json JETT_MODELS_DIR=/jett/models
USER node
EXPOSE 3000 8787
CMD ["jett-app"]
