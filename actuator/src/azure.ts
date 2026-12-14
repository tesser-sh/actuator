import { azureHostUserData, launchAdmitted, launchTags } from "@tesser/protocol/actuator-fence";
import { AwsRefused, AwsUnanswered, FenceRefused, FLEET_HOST_TAG, STAGE_TAG, type AzureActuatorConfig, type AzureHost } from "@tesser/protocol/actuator-rpc";
import { Clock, Duration, Effect } from "effect";

const ARM = "https://management.azure.com";
const COMPUTE_API = "2024-07-01";
const NETWORK_API = "2024-05-01";
const ARM_TIMEOUT = Duration.seconds(30);
const TOKEN_EARLY_MS = 5 * 60_000;
const PROVISIONED_POLLS = 30;
const PROVISIONED_EVERY = Duration.seconds(1);
const ADMIN = "tesser";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

type State = AzureHost["state"];

export function azureState(provisioning: string | undefined, power: string | undefined): State {
  const p = (provisioning ?? "").toLowerCase();
  if (p === "deleting") return "shutting-down";
  if (p === "failed") return "stopped";
  switch ((power ?? "").toLowerCase()) {
    case "powerstate/running":
      return p === "succeeded" ? "running" : "pending";
    case "powerstate/stopping":
    case "powerstate/deallocating":
      return "stopping";
    case "powerstate/stopped":
    case "powerstate/deallocated":
      return "stopped";
    default:
      return "pending";
  }
}

interface ArmError {
  readonly error?: { readonly code?: string; readonly message?: string };
}

export function armRefusal(status: number, body: string): AwsRefused {
  let parsed: ArmError = {};
  try {
    parsed = JSON.parse(body) as ArmError;
  } catch {}
  const code = parsed.error?.code ?? (status === 429 ? "TooManyRequests" : `HTTP${status}`);
  return new AwsRefused({ code, message: (parsed.error?.message ?? body).slice(0, 1000) });
}

const sshKey = Effect.promise(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const field = (bytes: Uint8Array) => [...new Uint8Array(new Uint32Array([bytes.length]).buffer).reverse(), ...bytes];
  const blob = new Uint8Array([...field(new TextEncoder().encode("ssh-ed25519")), ...field(raw)]);
  return `ssh-ed25519 ${btoa(String.fromCharCode(...blob))}`;
});

interface Vm {
  readonly id: string;
  readonly name: string;
  readonly tags?: Record<string, string>;
  readonly identity?: { readonly principalId?: string };
  readonly properties?: { readonly provisioningState?: string; readonly timeCreated?: string; readonly hardwareProfile?: { readonly vmSize?: string } };
}

interface VmStatus {
  readonly id: string;
  readonly properties?: { readonly instanceView?: { readonly statuses?: readonly { readonly code?: string }[] } };
}

export interface IdentityEndpoint {
  readonly url: string;
  readonly headers: Record<string, string>;
}

export const identityEndpoint = (env: Record<string, string | undefined>): IdentityEndpoint =>
  env.IDENTITY_ENDPOINT !== undefined && env.IDENTITY_HEADER !== undefined
    ? { url: `${env.IDENTITY_ENDPOINT}?api-version=2019-08-01`, headers: { "x-identity-header": env.IDENTITY_HEADER } }
    : { url: "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01", headers: { metadata: "true" } };

export const managedIdentity = (endpoint: IdentityEndpoint, clientId: string | undefined, fetcher: Fetch) => {
  const held = new Map<string, { token: string; until: number }>();
  return (resource: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cached = held.get(resource);
      if (cached !== undefined && cached.until > now) return cached.token;
      const url = `${endpoint.url}&resource=${encodeURIComponent(resource)}${clientId === undefined ? "" : `&client_id=${clientId}`}`;
      const res = yield* Effect.tryPromise({
        try: async () => {
          const r = await fetcher(url, { headers: endpoint.headers });
          return { status: r.status, body: await r.text() };
        },
        catch: (err) => new AwsUnanswered({ service: "entra", action: "managed identity", message: String(err).slice(0, 1000) }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: ARM_TIMEOUT,
          orElse: () => Effect.fail(new AwsUnanswered({ service: "entra", action: "managed identity", message: `no answer in ${Duration.format(ARM_TIMEOUT)}` })),
        }),
      );
      if (res.status !== 200) return yield* new AwsRefused({ code: `ManagedIdentity${res.status}`, message: res.body.slice(0, 1000) });
      const got = JSON.parse(res.body) as { access_token?: string; expires_on?: string | number };
      if (got.access_token === undefined) return yield* new AwsUnanswered({ service: "entra", action: "managed identity", message: "the identity endpoint answered without a token" });
      const expires = Number(got.expires_on) * 1000;
      held.set(resource, { token: got.access_token, until: (Number.isFinite(expires) ? expires : now + 3_600_000) - TOKEN_EARLY_MS });
      return got.access_token;
    }).pipe(Effect.withSpan("azure.managedIdentity"));
};

export const makeAzure = (config: AzureActuatorConfig, mint: (resource: string) => Effect.Effect<string, AwsRefused | AwsUnanswered>, fetcher: Fetch = (url, init) => fetch(url, init)) => {
  const site = (location: string) =>
    location === config.location ? Effect.succeed(config) : Effect.fail(new FenceRefused({ fence: "not-configured", message: `this actuator launches in Azure ${config.location}, not ${location}` }));

  const call = (action: string, url: string, init: RequestInit) =>
    Effect.tryPromise({
      try: async () => {
        const res = await fetcher(url, init);
        return { status: res.status, body: await res.text() };
      },
      catch: (err) => new AwsUnanswered({ service: "arm", action, message: String(err).slice(0, 1000) }),
    }).pipe(Effect.timeoutOrElse({ duration: ARM_TIMEOUT, orElse: () => Effect.fail(new AwsUnanswered({ service: "arm", action, message: `no answer in ${Duration.format(ARM_TIMEOUT)}` })) }));

  const token = mint(`${ARM}/`);

  const arm = Effect.fn("azure.arm")(function* (method: string, path: string, api: string, body?: unknown) {
    const bearer = yield* token;
    const url = `${ARM}${path}${path.includes("?") ? "&" : "?"}api-version=${api}`;
    const res = yield* call(`${method} ${path.replace(/\/subscriptions\/[^/]+\/resourceGroups\/[^/]+/, "")}`.slice(0, 64), url, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status === 404 && method !== "PUT") return null;
    if (res.status >= 400) return yield* armRefusal(res.status, res.body);
    return res.body === "" ? {} : (JSON.parse(res.body) as unknown);
  });

  const group = `/subscriptions/${config.subscriptionId}/resourceGroups/${config.resourceGroup}`;

  const provisioned = Effect.fn("azure.provisioned")(function* (path: string, api: string) {
    for (let i = 0; i < PROVISIONED_POLLS; i++) {
      const got = (yield* arm("GET", path, api)) as { properties?: { provisioningState?: string } } | null;
      const state = got?.properties?.provisioningState;
      if (state === "Succeeded") return;
      if (state === "Failed") return yield* new AwsRefused({ code: "ProvisioningFailed", message: `${path.split("/").slice(-2).join(" ")} failed to provision` });
      yield* Effect.sleep(PROVISIONED_EVERY);
    }
    return yield* new AwsUnanswered({ service: "arm", action: "provisioned", message: `${path.split("/").slice(-2).join(" ")} did not provision in ${PROVISIONED_POLLS} s` });
  });

  const list = Effect.fn("azure.list")(function* (location: string, hostId: string | undefined, stage: string | undefined) {
    yield* site(location);
    const rg = group;
    const vms = ((yield* arm("GET", `${rg}/providers/Microsoft.Compute/virtualMachines`, COMPUTE_API)) as { value?: Vm[] } | null)?.value ?? [];
    const statuses =
      ((yield* arm("GET", `/subscriptions/${config.subscriptionId}/providers/Microsoft.Compute/virtualMachines?statusOnly=true`, COMPUTE_API)) as { value?: VmStatus[] } | null)?.value ?? [];
    const power = new Map(statuses.map((s) => [s.id.toLowerCase(), (s.properties?.instanceView?.statuses ?? []).map((x) => x.code ?? "").find((c) => c.startsWith("PowerState/"))]));
    return vms.flatMap((vm): AzureHost[] => {
      const tags = vm.tags ?? {};
      const host = tags[FLEET_HOST_TAG];
      if (host === undefined || vm.name !== host || (hostId !== undefined && host !== hostId) || (stage !== undefined && tags[STAGE_TAG] !== stage)) return [];
      const created = vm.properties?.timeCreated === undefined ? null : Date.parse(vm.properties.timeCreated);
      return [
        {
          hostId: host,
          principalId: vm.identity?.principalId ?? null,
          vmSize: vm.properties?.hardwareProfile?.vmSize ?? null,
          state: azureState(vm.properties?.provisioningState, power.get(vm.id.toLowerCase())),
          resourceGroupId: rg,
          launchedAt: created === null || Number.isNaN(created) ? null : created,
          tags,
        },
      ];
    });
  });

  const gone = Effect.fn("azure.gone")(function* (path: string, api: string) {
    if ((yield* arm("DELETE", path, api)) === null) return;
    for (let i = 0; i < PROVISIONED_POLLS; i++) {
      if ((yield* arm("GET", path, api)) === null) return;
      yield* Effect.sleep(PROVISIONED_EVERY);
    }
  });

  const unbuilt = Effect.fn("azure.unbuilt")(function* (vm: string, nic: string, pip: string) {
    if ((yield* arm("GET", vm, COMPUTE_API)) !== null) return;
    yield* gone(nic, NETWORK_API);
    yield* gone(pip, NETWORK_API);
  });

  const run = Effect.fn("azure.run")(function* (p: {
    location: string;
    hostId: string;
    vmSize: string;
    imageId: string;
    release: Parameters<typeof azureHostUserData>[2];
    tags: Readonly<Record<string, string>>;
  }) {
    yield* site(p.location);
    const rg = group;
    const vmPath = `${rg}/providers/Microsoft.Compute/virtualMachines/${p.hostId}`;
    const existing = (yield* arm("GET", vmPath, COMPUTE_API)) as Vm | null;
    if (existing?.properties?.provisioningState !== "Failed" && existing?.identity?.principalId !== undefined) return { principalId: existing.identity.principalId };
    const live = (yield* list(p.location, undefined, undefined)).filter((h) => h.state !== "terminated" && h.state !== "shutting-down" && h.hostId !== p.hostId).length;
    yield* Effect.fromResult(launchAdmitted(config.limits, live));
    const tags = launchTags(config, null, { ...p.tags, [FLEET_HOST_TAG]: p.hostId });
    const pip = `${rg}/providers/Microsoft.Network/publicIPAddresses/${p.hostId}`;
    const nic = `${rg}/providers/Microsoft.Network/networkInterfaces/${p.hostId}`;
    if (existing !== null) {
      yield* gone(vmPath, COMPUTE_API);
      yield* unbuilt(vmPath, nic, pip);
    }
    yield* arm("PUT", pip, NETWORK_API, { location: p.location, tags, sku: { name: "Standard" }, properties: { publicIPAllocationMethod: "Static", publicIPAddressVersion: "IPv4" } });
    yield* provisioned(pip, NETWORK_API);
    yield* arm("PUT", nic, NETWORK_API, {
      location: p.location,
      tags,
      properties: {
        enableAcceleratedNetworking: true,
        ipConfigurations: [{ name: "ip", properties: { subnet: { id: config.subnetResourceId }, publicIPAddress: { id: pip, properties: { deleteOption: "Delete" } } } }],
      },
    });
    yield* provisioned(nic, NETWORK_API);
    const vm = (yield* arm("PUT", vmPath, COMPUTE_API, {
      location: p.location,
      tags,
      identity: { type: "SystemAssigned, UserAssigned", userAssignedIdentities: { [config.hostStore.identityId]: {} } },
      properties: {
        hardwareProfile: { vmSize: p.vmSize },
        storageProfile: { imageReference: { id: p.imageId }, osDisk: { createOption: "FromImage", deleteOption: "Delete", managedDisk: { storageAccountType: "Premium_LRS" } } },
        osProfile: {
          computerName: p.hostId,
          adminUsername: ADMIN,
          linuxConfiguration: { disablePasswordAuthentication: true, ssh: { publicKeys: [{ path: `/home/${ADMIN}/.ssh/authorized_keys`, keyData: yield* sshKey }] } },
        },
        userData: btoa(azureHostUserData(config, p.hostId, p.release)),
        networkProfile: { networkInterfaces: [{ id: nic, properties: { deleteOption: "Delete" } }] },
        diagnosticsProfile: { bootDiagnostics: { enabled: true } },
      },
    }).pipe(Effect.tapError(() => Effect.ignore(unbuilt(vmPath, nic, pip))))) as Vm | null;
    const principalId = vm?.identity?.principalId ?? (yield* list(p.location, p.hostId, undefined))[0]?.principalId ?? null;
    if (principalId === null) return yield* new AwsUnanswered({ service: "arm", action: "PUT virtualMachines", message: `${p.hostId} has no managed identity yet` });
    return { principalId };
  });

  const remove = Effect.fn("azure.remove")(function* (location: string, hostId: string) {
    yield* site(location);
    const rg = group;
    const vm = yield* arm("DELETE", `${rg}/providers/Microsoft.Compute/virtualMachines/${hostId}`, COMPUTE_API);
    if (vm !== null) return "deleted" as const;
    yield* arm("DELETE", `${rg}/providers/Microsoft.Network/networkInterfaces/${hostId}`, NETWORK_API);
    yield* arm("DELETE", `${rg}/providers/Microsoft.Network/publicIPAddresses/${hostId}`, NETWORK_API);
    return "gone" as const;
  });

  const power = Effect.fn("azure.power")(function* (location: string, hostId: string, action: "deallocate" | "start") {
    yield* site(location);
    return yield* arm("POST", `${group}/providers/Microsoft.Compute/virtualMachines/${hostId}/${action}`, COMPUTE_API);
  });

  return { list, run, remove, power };
};

const minters = new Map<string, (resource: string) => Effect.Effect<string, AwsRefused | AwsUnanswered>>();

export const azureIdentity = (config: AzureActuatorConfig) => {
  const key = config.identityClientId ?? "";
  let mint = minters.get(key);
  if (mint === undefined) {
    mint = managedIdentity(identityEndpoint(process.env), config.identityClientId, (url, init) => fetch(url, init));
    minters.set(key, mint);
  }
  return mint;
};
