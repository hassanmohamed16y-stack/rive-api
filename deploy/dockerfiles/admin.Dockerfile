# Admin dashboard (Vite + React): build static files, serve them with nginx.
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ARG VITE_API_URL
ENV VITE_API_URL=$VITE_API_URL
RUN NODE_OPTIONS=--max-old-space-size=3072 npm run build

# Unprivileged nginx (uid 101, listens on 8080, pid/cache under /tmp).
FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
# Single-page app: unknown paths fall back to index.html (same as vercel.json rewrites).
USER root
# Patched Alpine packages on every rebuild (the base image is only rebuilt now and then), like the backend and store images.
RUN apk update && apk upgrade --no-cache
RUN printf '%s\n' \
  'server {' \
  '  listen 8080;' \
  '  root /usr/share/nginx/html;' \
  '  location /assets/ { expires 1y; add_header Cache-Control "public, immutable"; try_files $uri =404; }' \
  '  location / { add_header Cache-Control "no-cache"; try_files $uri $uri/ /index.html; }' \
  '}' > /etc/nginx/conf.d/default.conf
USER 101
EXPOSE 8080
