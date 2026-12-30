FROM node:26-trixie-slim AS build
# workerd, which the build also runs, needs root certificates to start.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Set with --build-arg to keep outage results for longer than 30 days.
ARG FAILSTAGE_RESULT_DAYS=""
ARG FAILSTAGE_DOMAIN=""
RUN npm run build
# workerd is a single binary. Copy it out of whichever platform package was installed.
RUN cp "$(ls node_modules/@cloudflare/workerd-linux-*/bin/workerd | head -n 1)" /workerd

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --uid 10001 failstage \
	&& install -d -o failstage /data
WORKDIR /app
COPY --from=build /workerd /usr/local/bin/workerd
COPY --from=build /app/.cloudflare/output ./.cloudflare/output
USER failstage
VOLUME /data
EXPOSE 8787
# --experimental turns on workerd's static file support.
CMD ["workerd", "serve", "--experimental", "-s", "http=*:8787", "--data-dir", "/data", "."]
