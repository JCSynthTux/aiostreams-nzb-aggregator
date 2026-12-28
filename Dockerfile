FROM oven/bun:1.4 AS base
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src
RUN rm -f src/*.test.ts

FROM oven/bun:1.4-slim AS runtime
WORKDIR /app
RUN mkdir -p /config /secrets

ENV NODE_ENV=production
ENV PORT=8080
ENV CONFIG_PATH=/config/config.yaml
ENV SECRETS_PATH=/secrets/secrets.yaml

COPY --from=base /app/node_modules ./node_modules
COPY --from=base /app/package.json ./package.json
COPY --from=base /app/tsconfig.json ./tsconfig.json
COPY --from=base /app/src ./src

USER bun
EXPOSE 8080

ENTRYPOINT ["bun", "run", "src/index.ts"]
