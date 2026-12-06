FROM node:20
RUN apt-get update && apt-get install -y ffmpeg curl build-essential pkg-config libssl-dev
RUN curl https://sh.rustup.rs -sSf | sh -s -- -y
ENV PATH="/root/.cargo/bin:$PATH"
RUN /root/.cargo/bin/cargo install lux || true
WORKDIR /app
COPY package.json ./
RUN npm install
COPY . .
ENV LUX_BIN=/root/.cargo/bin/lux
CMD ["node", "servidor.mjs"]
