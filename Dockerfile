# The build stage only bundles JavaScript: run it natively, not under QEMU (npm crashes there on arm64).
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json server.js ./
RUN npm install && npm run build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/dist/server.js ./
EXPOSE 3001
CMD ["node", "server.js"]
