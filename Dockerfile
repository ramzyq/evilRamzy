FROM node:22-bookworm-slim
# DejaVu fonts: generated PDFs need a Unicode font (Twi letters like ɛ and ɔ).
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
ENV NODE_ENV=production DATA_DIR=/data
RUN mkdir -p /data
VOLUME ["/data"]
CMD ["node", "src/index.js"]
