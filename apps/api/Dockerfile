FROM node:22-alpine
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --no-frozen-lockfile
RUN DATABASE_URL="postgresql://build:build@localhost:5432/chitohear?schema=public" pnpm --filter @chitohear/api exec prisma generate
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["sh", "-c", "pnpm db:push && pnpm start"]
