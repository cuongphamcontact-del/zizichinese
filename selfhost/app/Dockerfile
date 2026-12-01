# Build context = thư mục gốc repo (để copy được web tĩnh)
FROM node:22-alpine AS build
WORKDIR /app
COPY selfhost/app/package.json selfhost/app/package-lock.json ./
# Secret 'ca' chỉ dùng khi build sau proxy có CA riêng (không ảnh hưởng server thường)
RUN --mount=type=secret,id=ca,required=false sh -c '[ -f /run/secrets/ca ] && export NODE_EXTRA_CA_CERTS=/run/secrets/ca; npm ci'
COPY selfhost/app/tsconfig.json ./
COPY selfhost/app/src ./src
COPY selfhost/app/scripts ./scripts
RUN npx tsc -p tsconfig.json && npm prune --omit=dev
# supabase-js bản UMD phục vụ cho trình duyệt (giữ đúng phiên bản front-end đang dùng)
RUN --mount=type=secret,id=ca,required=false sh -c '[ -f /run/secrets/ca ] && export NODE_EXTRA_CA_CERTS=/run/secrets/ca; npm i --no-save -E @supabase/supabase-js@2.45.4'

FROM node:22-alpine
# (không cài thêm gói hệ thống; tini do compose `init: true` lo)
WORKDIR /app
ENV NODE_ENV=production PORT=6000 WEB_ROOT=/srv/web STORAGE_ROOT=/data/storage
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY selfhost/app/package.json ./
# Web tĩnh: giữ nguyên file của repo
COPY index.html bo-thu.html CNAME /srv/web/
COPY assets /srv/web/assets
COPY tieng-trung-khu-cong-nghiep /srv/web/tieng-trung-khu-cong-nghiep
RUN mkdir -p /data/storage && chown -R node:node /data
USER node
EXPOSE 6000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:6000/api/health | grep -q '"ok":true' || exit 1

CMD ["node", "dist/src/index.js"]
