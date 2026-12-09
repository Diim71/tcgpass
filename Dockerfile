FROM node:22-alpine
RUN apk add --no-cache openssl

EXPOSE 3000
WORKDIR /app

COPY package.json package-lock.json* ./
# Full install for the build (Vite and friends are dev dependencies), pruned afterwards.
RUN npm ci && npm cache clean --force

COPY . .
RUN npx prisma generate && npm run build && npm prune --omit=dev

ENV NODE_ENV=production
# Runs database migrations, then the web server (which also runs background jobs).
CMD ["npm", "run", "docker-start"]
