# syntax=docker/dockerfile:1
# Production image for the API (Feature 18). Build: docker build -t pimp-my-t-shirt-be .
# Every setting comes from the environment at run time (see .env.example and docs/deployment.md).

ARG NODE_IMAGE=node:26-bookworm-slim

# --- build: install everything, generate the GraphQL types, compile ----------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
# Node 26 no longer ships corepack: install it, then it provides the Yarn version in package.json.
RUN npm install --global corepack@latest && corepack enable
COPY package.json yarn.lock .yarnrc.yml ./
# Codegen needs the schema files, so the install skips it here and the build runs it.
RUN SKIP_CODEGEN=1 yarn install --immutable
COPY codegen.ts tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN yarn build

# --- production dependencies only --------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# Node 26 no longer ships corepack: install it, then it provides the Yarn version in package.json.
RUN npm install --global corepack@latest && corepack enable
COPY package.json yarn.lock .yarnrc.yml ./
RUN SKIP_CODEGEN=1 yarn workspaces focus --production && yarn cache clean --all

# --- runtime -----------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# The official image's unprivileged user.
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Node itself is PID 1 so SIGTERM reaches the graceful shutdown (no yarn or shell in between).
CMD ["node", "dist/server.js"]
