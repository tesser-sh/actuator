FROM --platform=$BUILDPLATFORM oven/bun:1.4.2 AS build
ARG VERSION=0.0.0
ARG TARGETARCH
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts
RUN bun build --compile --minify --target=bun-linux-$([ "$TARGETARCH" = amd64 ] && echo x64 || echo arm64) --define "__ACTUATOR_VERSION__=\"${VERSION}\"" actuator/src/main.ts --outfile /actuator

FROM gcr.io/distroless/base-debian12:nonroot
COPY --from=build /actuator /actuator
USER nonroot
ENTRYPOINT ["/actuator"]
