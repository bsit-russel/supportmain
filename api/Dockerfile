# Build from the repository root: docker build -f api/Dockerfile .
FROM node:22-alpine AS build
RUN npm install -g pnpm@9.15.9
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @supportmain/shared build \
 && pnpm --filter @supportmain/api build \
 && pnpm --filter @supportmain/api deploy --prod /out \
 && cp -r api/dist /out/dist \
 && cp -r api/drizzle /out/drizzle

FROM node:22-alpine
ENV NODE_ENV=production
# For the backup service (the same image): the database tools, GNU tar and the NAS (SMB) client.
RUN apk add --no-cache postgresql17-client tar samba-client
WORKDIR /app
COPY --from=build /out ./
# The installed version, shown in Settings, Admin, Updates.
COPY --from=build /repo/VERSION ./VERSION
# Attachments live here (a volume in compose.yaml); a new volume takes this owner.
RUN mkdir -p /data/files /data/certs /data/backups /data/downloads /run/caddy-admin && chown node:node /data/files /data/certs /data/downloads
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
