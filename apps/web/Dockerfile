FROM node:22-alpine
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --no-frozen-lockfile
RUN pnpm --filter @chitohear/web build
ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "--filter", "@chitohear/web", "start"]
