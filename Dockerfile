# Build:  docker build --target coordinator -t jett-coordinator .
#         docker build --target node        -t jett-node .
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
RUN cargo build --release --locked

FROM debian:bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home jett
USER jett

FROM base AS coordinator
USER root
RUN mkdir /data && chown jett /data
USER jett
VOLUME /data
COPY --from=build /src/target/release/jett-coordinator /usr/local/bin/
# Mount models.json and the tokenizers at /jett (docker-compose.yml does).
ENV JETT_ADDR=0.0.0.0:8787 JETT_STATE_FILE=/data/jett-state.json \
    JETT_CATALOG=/jett/models.json JETT_MODELS_DIR=/jett/models
EXPOSE 8787
CMD ["jett-coordinator"]

FROM base AS node
COPY --from=build /src/target/release/jett-node /usr/local/bin/
CMD ["jett-node"]
