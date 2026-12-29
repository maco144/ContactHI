FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=builder /app/dist ./dist
COPY public ./public
ENV NODE_ENV=production
# The image's unprivileged user (uid 1000). The app writes no files; dist/ stays root-owned and read-only to it.
USER node
EXPOSE 3001
CMD ["node", "dist/index.js"]
