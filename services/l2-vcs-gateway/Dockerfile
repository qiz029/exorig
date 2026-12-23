# syntax=docker/dockerfile:1.7

FROM golang:1.26-alpine AS builder

WORKDIR /src

RUN apk add --no-cache git ca-certificates

COPY go.mod go.sum ./
RUN go mod download

COPY . .

RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/l2-vcs-gateway ./cmd/l2-vcs-gateway

FROM alpine:3.21

RUN apk add --no-cache git ca-certificates curl tzdata && \
    adduser -D -u 10001 -H exorig

COPY --from=builder /out/l2-vcs-gateway /usr/local/bin/l2-vcs-gateway

USER exorig

ENV PORT=8081
EXPOSE 8081

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/healthz" || exit 1

ENTRYPOINT ["/usr/local/bin/l2-vcs-gateway"]
