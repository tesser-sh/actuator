import { AccessDeniedException, UnknownAwsError } from "@distilled.cloud/aws/Errors";
import { IncorrectInstanceState, InsufficientInstanceCapacity, InvalidInstanceIDNotFound, RequestLimitExceeded, UnauthorizedOperation, Unsupported } from "@distilled.cloud/aws/ec2";
import { AccessDenied } from "@distilled.cloud/aws/s3";
import { Schema, SchemaTransformation } from "effect";
import type { YieldableError } from "effect/Cause";
import { Rpc, RpcGroup } from "effect/rpc";
import { cloudTagsProblem } from "./aws.ts";
import { AWS_REGION_RE } from "./env.ts";
import { FLEET_HOST_TAG, HOST_ID, HostTarget, MAX_FLEET_FILES } from "./fleet.ts";
import { BOX_ID_PATTERN, ORG_ID_PATTERN } from "./org.ts";

export { FLEET_HOST_TAG };
export const MIN_INSTANCE_ACTUATOR = "1.6.0";
export const MOVE_TAG = "tesser:move";
export const ORG_TAG = "tesser:org";
export const STAGE_TAG = "tesser:stage";
const CHUNK_DELETE_BATCH = 1000;
const PARAMETER_DELETE_BATCH = 10;
const MAX_IDS = 100;
const MAX_LISTED = 1000;

const pattern = (re: RegExp) => Schema.String.check(Schema.isPattern(re));
const between = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const most = <S extends Schema.Top>(item: S, n: number) => Schema.Array(item).check(Schema.isMaxLength(n));
const some = <S extends Schema.Top>(item: S, n: number) => Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(n));
const text = (n: number) => Schema.String.check(Schema.isMaxLength(n));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const OrgId = pattern(ORG_ID_PATTERN);
const AccountId = pattern(/^\d{12}$/);
const Region = pattern(AWS_REGION_RE);
const InstanceId = pattern(/^i-[0-9a-f]{8,17}$/);
const VolumeId = pattern(/^vol-[0-9a-f]{8,17}$/);
const SubnetId = pattern(/^subnet-[0-9a-f]{8,17}$/);
const SecurityGroupId = pattern(/^sg-[0-9a-f]{8,17}$/);
const VpcId = pattern(/^vpc-[0-9a-f]{8,17}$/);
const ImageId = pattern(/^ami-[0-9a-f]{8,17}$/);
export const InstanceType = pattern(/^[a-z][a-z0-9-]*\.[a-z0-9-]+$/);
const Zone = pattern(/^[a-z]{2}(-[a-z]+)+-\d{1,2}[a-z]$/);
const Device = pattern(/^\/dev\/sd[f-p]$/);
export const ChunkId = pattern(/^[0-9a-f]{64}$/);
const BoxId = pattern(BOX_ID_PATTERN);
const HostId = pattern(HOST_ID);
const ClientToken = pattern(/^[\w-]{1,64}$/);
const Bucket = pattern(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
const ProfileName = pattern(/^[\w+=,.@-]{1,128}$/);
const ProfileArn = pattern(/^arn:aws:iam::\d{12}:instance-profile\/[\w+=,.@/-]+$/);
const RoleArn = pattern(/^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/);
const ZoneId = pattern(/^[a-z]{3,4}\d{1,2}-az\d{1,2}$/);
const Day = pattern(/^\d{4}-\d{2}-\d{2}$/);
const ObjectKey = Schema.String.check(Schema.isBetweenLength(1, 1024));
const ParameterName = pattern(/^\/[\w.\-/]{1,1010}$/);
const Version = pattern(/^\d+\.\d+\.\d+$/);
const CellUrl = Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/?$/));
const Tags = Schema.Record(text(128), text(256)).check(Schema.makeFilter((t: Record<string, string>) => Object.keys(t).length <= 50));

const Uuid = pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const AzureLocation = pattern(/^[a-z]+[a-z0-9]*$/);
const ResourceGroup = pattern(/^[\w.()-]{1,90}$/);
const SubnetResourceId = pattern(/^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[\w.()-]{1,90}\/providers\/Microsoft\.Network\/virtualNetworks\/[\w.-]{1,64}\/subnets\/[\w.-]{1,80}$/);
const GalleryImage = pattern(
  /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[\w.()-]{1,90}\/providers\/Microsoft\.Compute\/galleries\/\w[\w.]{0,79}\/images\/[\w.-]{1,80}\/versions\/\d+\.\d+\.\d+$/,
);
const VmSize = pattern(/^Standard_\w{1,40}$/);
const UserAssignedIdentity = pattern(/^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[\w.()-]{1,90}\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[\w-]{3,128}$/);

const ImageSource = Schema.Union([Schema.Struct({ id: ImageId }), Schema.Struct({ owner: AccountId })]);

export const ActuatorLimits = Schema.Struct({
  maxInstances: between(1, 10_000),
  mutationsPerMinute: between(1, 10_000),
  launchesPerHour: between(1, 10_000),
});
export type ActuatorLimits = typeof ActuatorLimits.Type;

const seat = {
  cellUrl: CellUrl,
  accountId: AccountId,
  region: Region,
  vpcId: VpcId,
  subnetIds: some(SubnetId, 8),
  securityGroupId: SecurityGroupId,
  box: Schema.Struct({ image: ImageSource, instanceProfile: ProfileName }),
  fleet: Schema.Struct({ image: ImageSource, instanceProfileArn: ProfileArn }),
  limits: ActuatorLimits,
};

export const SelfHostConfig = Schema.Struct({
  kind: Schema.Literal("selfHost"),
  ...seat,
  orgId: OrgId,
  tags: Tags.check(Schema.makeFilter((t: Record<string, string>) => cloudTagsProblem(t) ?? undefined)),
  snapshots: Schema.Struct({ bucket: Bucket }),
  parameterStore: Schema.Boolean,
});
export type SelfHostConfig = typeof SelfHostConfig.Type;

export const HostedConfig = Schema.Struct({
  kind: Schema.Literal("hosted"),
  ...seat,
  snapshots: Schema.Struct({ bucket: Bucket, orgRoleArn: RoleArn }),
  images: Schema.NullOr(Schema.Struct({ buckets: Schema.Record(Region, Bucket), readerRoleArn: RoleArn })),
  hosts: Schema.Struct({ bucket: Bucket }),
});
export type HostedConfig = typeof HostedConfig.Type;

export const AzureActuatorConfig = Schema.Struct({
  kind: Schema.Literal("azure"),
  cellUrl: CellUrl,
  location: AzureLocation,
  tenantId: Uuid,
  subscriptionId: Uuid,
  resourceGroup: ResourceGroup,
  subnetResourceId: SubnetResourceId,
  audience: pattern(/^api:\/\/[\w./-]{1,200}$/),
  identityClientId: Schema.optionalKey(Uuid),
  hostsBucket: Bucket,
  hostStore: Schema.Struct({ identityId: UserAssignedIdentity, clientId: Uuid, roleArn: RoleArn, region: Region }),
  limits: ActuatorLimits,
});
export type AzureActuatorConfig = typeof AzureActuatorConfig.Type;

export const ActuatorConfig = Schema.Union([SelfHostConfig, HostedConfig, AzureActuatorConfig]);
export type ActuatorConfig = typeof ActuatorConfig.Type;
export type AwsActuatorConfig = SelfHostConfig | HostedConfig;
export type ActuatorKind = ActuatorConfig["kind"];

export const actuatorUrl = (config: ActuatorConfig) =>
  `${config.cellUrl.replace(/\/$/, "").replace(/^https:/, "wss:")}/v1/actuator/${config.kind === "selfHost" ? config.orgId : config.kind === "azure" ? `azure/${config.location}` : `hosted/${config.region}`}`;

export const ACTUATOR_ROLE_HEADER = "x-tesser-actuator-role";

export const actuatorRoleArn = (callerArn: string | undefined) => {
  const m = callerArn?.match(/^arn:(aws[\w-]*):sts::(\d{12}):assumed-role\/([\w+=,.@-]{1,64})\//);
  return m == null ? undefined : `arn:${m[1]}:iam::${m[2]}:role/${m[3]}`;
};

export interface ClaimedActuatorRole {
  readonly accountId: string | null;
  readonly role: string | null;
}

export const claimedActuatorRole = (header: string | null): ClaimedActuatorRole => {
  const m = header?.match(/^arn:aws[\w-]*:iam::(\d{12}):role\/([\w+=,.@-]{1,64})$/);
  return m == null ? { accountId: null, role: null } : { accountId: m[1]!, role: m[2]! };
};

export const ACTUATOR_PING = JSON.stringify({ to: "server", m: { _tag: "Ping" } });
export const ACTUATOR_PONG = JSON.stringify({ to: "client", m: { _tag: "Pong" } });

const Service = Schema.Literals(["ec2", "ssm", "s3", "servicequotas", "iam", "sts", "ce", "arm", "entra"]);

export class AwsRefused extends Schema.TaggedError<AwsRefused>()("AwsRefused", { code: Schema.String, message: Schema.String }) {}
export class AwsUnanswered extends Schema.TaggedError<AwsUnanswered>()("AwsUnanswered", { service: Service, action: text(64), message: text(1000) }) {}
const Fence = Schema.Literals(["instances", "not-configured", "org", "hosted-only", "self-host-only", "azure-only", "not-on-azure"]);
export class FenceRefused extends Schema.TaggedError<FenceRefused>()("FenceRefused", { fence: Fence, message: text(1000) }) {}
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", { retryAfterMs: between(1, 3_600_000) }) {}
export class DeadlinePassed extends Schema.TaggedError<DeadlinePassed>()("DeadlinePassed", { sendBefore: Count, at: Count }) {}
export class HelloRefused extends Schema.TaggedError<HelloRefused>()("HelloRefused", { message: text(1000) }) {}

export interface AwsErrorClass {
  readonly identifier: string;
  is(u: unknown): boolean;
  new (props: { readonly message?: string }): YieldableError & { readonly _tag: string };
}

const answered = <C extends AwsErrorClass>(C: C) =>
  Schema.Struct({ _tag: Schema.Literal(C.identifier), message: Schema.optionalKey(Schema.String) }).pipe(
    Schema.decodeTo(
      Schema.declare((u): u is InstanceType<C> => C.is(u)),
      SchemaTransformation.transform({
        decode: ({ message }) => new C(message === undefined ? {} : { message }) as InstanceType<C>,
        encode: (e) => ({ _tag: e._tag, message: e.message }),
      }),
    ),
  );

const refusedOnWire = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String) }).pipe(
  Schema.decodeTo(
    AwsRefused,
    SchemaTransformation.transform({
      decode: ({ _tag, message }) => ({ _tag: "AwsRefused" as const, code: _tag, message: message ?? "" }),
      encode: ({ code, message }) => ({ _tag: code, message }),
    }),
  ),
);

const refusals = <const K extends readonly AwsErrorClass[]>(known: K) => Schema.Union([...known.map(answered), AwsUnanswered, FenceRefused, RateLimited, refusedOnWire]);
const refusalsInTime = <const K extends readonly AwsErrorClass[]>(known: K) => Schema.Union([...known.map(answered), AwsUnanswered, FenceRefused, RateLimited, DeadlinePassed, refusedOnWire]);

export type AwsAnswer = UnknownAwsError | { readonly _tag: string; readonly message?: string | undefined };

export const refusal =
  <const K extends readonly AwsErrorClass[]>(known: K) =>
  (e: AwsAnswer): InstanceType<K[number]> | AwsRefused => {
    const code = UnknownAwsError.is(e) ? (e.code ?? String(e.status)) : e._tag;
    const message = e.message ?? "";
    const C = known.find((k) => k.identifier === code);
    return C === undefined ? new AwsRefused({ code, message }) : (new C({ message }) as InstanceType<K[number]>);
  };

export const KnownAwsErrors = {
  RunBox: [InsufficientInstanceCapacity, RequestLimitExceeded],
  RunHost: [InsufficientInstanceCapacity, Unsupported, RequestLimitExceeded],
  RunParent: [InsufficientInstanceCapacity, Unsupported, RequestLimitExceeded],
  StopInstance: [IncorrectInstanceState, InvalidInstanceIDNotFound],
  StartInstance: [InsufficientInstanceCapacity],
  TagInstances: [InvalidInstanceIDNotFound],
  DryRun: [UnauthorizedOperation],
  DescribeInstances: [InvalidInstanceIDNotFound],
  DescribeRouteTables: [UnauthorizedOperation],
  ProbeVersionDelete: [AccessDenied, AccessDeniedException],
  None: [],
} as const;

const Refused = refusals(KnownAwsErrors.None);

const InstanceState = Schema.Literals(["pending", "running", "stopping", "stopped", "shutting-down", "terminated"]);
const StopHow = Schema.Literals(["stop", "hibernate", "hibernate-only", "force", "halt"]);

const runBox = {
  clientToken: ClientToken,
  orgId: OrgId,
  boxId: BoxId,
  instanceType: InstanceType,
  subnetId: SubnetId,
  securityGroupId: SecurityGroupId,
  imageId: ImageId,
  rootGb: between(8, 16_384),
  memoryGb: between(1, 1024),
  homeGb: Schema.NullOr(between(1, 16_384)),
  throughputMbps: Schema.NullOr(between(125, 2000)),
  tags: Tags,
};
const SendBefore = Schema.optionalKey(Count);
const Operation = Schema.optionalKey(Schema.Struct({ fleetId: text(128), term: between(1, Number.MAX_SAFE_INTEGER), token: ClientToken, sendBefore: Count }));
const runHost = {
  operation: Operation,
  executor: Schema.optionalKey(ActuatorConfig),
  clientToken: ClientToken,
  orgId: Schema.NullOr(OrgId),
  hostId: HostId,
  instanceType: InstanceType,
  subnetId: SubnetId,
  imageId: ImageId,
  release: HostTarget,
  disk: Schema.Struct({ gb: between(1, 16_384), iops: between(3000, 80_000), mbps: between(125, 2000) }),
  market: Schema.optionalKey(Schema.Literal("spot")),
  tags: Tags,
};
const runParent = { ...runHost, nitro: Schema.Struct({ mempoolMiB: between(512, 1 << 20) }) };
const hostRelease = runHost.release;
const azureRunHost = { location: AzureLocation, hostId: HostId, vmSize: VmSize, imageId: GalleryImage, release: hostRelease, tags: Tags };
const azureHostRef = { location: AzureLocation, hostId: HostId };
const AzureHost = Schema.Struct({
  hostId: HostId,
  principalId: Schema.NullOr(Uuid),
  vmSize: Schema.NullOr(text(64)),
  state: Schema.Literals(["pending", "running", "stopping", "stopped", "shutting-down", "terminated"]),
  resourceGroupId: text(300),
  launchedAt: Schema.NullOr(Count),
  tags: Tags,
});
export type AzureHost = typeof AzureHost.Type;
const OpGeneration = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
const stopInstance = { instanceId: InstanceId, how: StopHow, generation: OpGeneration };
const startInstance = { instanceId: InstanceId, generation: OpGeneration };
const rebootInstances = { instanceIds: some(InstanceId, MAX_IDS) };
const terminateInstances = { operation: Operation, instanceIds: some(InstanceId, MAX_IDS), skipOsShutdown: Schema.optionalKey(Schema.Boolean) };
const tagInstances = { instanceIds: some(InstanceId, MAX_IDS), tags: Tags };
const createVolume = {
  clientToken: ClientToken,
  orgId: OrgId,
  zone: Zone,
  sizeGb: between(1, 16_384),
  iops: Schema.NullOr(between(3000, 80_000)),
  throughputMbps: Schema.NullOr(between(125, 2000)),
  tags: Tags,
};
const attachVolume = { volumeId: VolumeId, instanceId: InstanceId, device: Device };
const detachVolume = { volumeId: VolumeId };
const deleteVolume = { volumeId: VolumeId };
const modifyVolume = { volumeId: VolumeId, throughputMbps: between(125, 2000), iops: between(3000, 80_000) };

const Ec2Mutation = Schema.Union([
  Schema.TaggedStruct("RunBox", runBox),
  Schema.TaggedStruct("RunHost", runHost),
  Schema.TaggedStruct("RunParent", runParent),
  Schema.TaggedStruct("StopInstance", stopInstance),
  Schema.TaggedStruct("StartInstance", startInstance),
  Schema.TaggedStruct("RebootInstances", rebootInstances),
  Schema.TaggedStruct("TerminateInstances", terminateInstances),
  Schema.TaggedStruct("TagInstances", tagInstances),
  Schema.TaggedStruct("CreateVolume", createVolume),
  Schema.TaggedStruct("AttachVolume", attachVolume),
  Schema.TaggedStruct("DetachVolume", detachVolume),
  Schema.TaggedStruct("DeleteVolume", deleteVolume),
  Schema.TaggedStruct("ModifyVolume", modifyVolume),
]);

const Instance = Schema.Struct({
  clientToken: Schema.optionalKey(text(128)),
  fleetProfile: Schema.optionalKey(ProfileArn),
  instanceId: InstanceId,
  state: InstanceState,
  instanceType: Schema.NullOr(InstanceType),
  zone: Schema.NullOr(Zone),
  subnetId: Schema.NullOr(SubnetId),
  privateIp: Schema.NullOr(text(15)),
  publicIp: Schema.NullOr(text(15)),
  launchedAt: Schema.NullOr(Count),
  profileArn: Schema.NullOr(ProfileArn),
  tags: Tags,
  reason: Schema.optionalKey(Schema.NullOr(text(512))),
});

export const InstanceQuery = Schema.Struct({
  capacity: Schema.optionalKey(Schema.Boolean),
  orgId: Schema.NullOr(OrgId),
  instanceIds: Schema.optionalKey(some(InstanceId, MAX_IDS)),
  tag: Schema.optionalKey(Schema.Struct({ key: Schema.Literals(["tesser:boxId", FLEET_HOST_TAG]), value: Schema.optionalKey(text(256)) })),
  stage: Schema.optionalKey(text(256)),
});
export type InstanceQuery = typeof InstanceQuery.Type;

const Volume = Schema.Struct({
  volumeId: VolumeId,
  state: Schema.Literals(["creating", "available", "in-use", "deleting", "deleted", "error"]),
  attachedTo: Schema.NullOr(InstanceId),
  attachState: Schema.NullOr(Schema.Literals(["attaching", "attached", "detaching", "detached", "busy"])),
  device: Schema.NullOr(text(32)),
  sizeGb: Count,
  throughputMbps: Schema.NullOr(Count),
  tags: Tags,
});

export const VolumeQuery = Schema.Struct({
  orgId: OrgId,
  volumeIds: Schema.optionalKey(some(VolumeId, MAX_IDS)),
  attachedTo: Schema.optionalKey(InstanceId),
  device: Schema.optionalKey(Schema.Literals(["/dev/sda1", "/dev/sdf"])),
  moving: Schema.optionalKey(Schema.Literal(true)),
});
export type VolumeQuery = typeof VolumeQuery.Type;

const VolumeModification = Schema.Struct({ state: Schema.Literals(["modifying", "optimizing", "completed", "failed"]), startMs: Count, targetMbps: Schema.NullOr(Count) });

export const VcpuUsage = Schema.Struct({ onDemand: Count, standardOnDemand: Count, orgHosts: Count });
export type VcpuUsage = typeof VcpuUsage.Type;

const Subnet = Schema.Struct({ subnetId: SubnetId, vpcId: VpcId, zone: Schema.NullOr(Zone), zoneId: Schema.NullOr(text(32)), cidrBlock: Schema.NullOr(text(18)), mapPublicIpOnLaunch: Schema.Boolean });
const Permission = Schema.Struct({
  protocol: text(8),
  fromPort: Schema.NullOr(between(-1, 65535)),
  toPort: Schema.NullOr(between(-1, 65535)),
  cidrs: most(text(64), 256),
  groupIds: most(SecurityGroupId, 256),
  prefixLists: most(text(32), 256),
});
const SecurityGroup = Schema.Struct({ groupId: SecurityGroupId, vpcId: VpcId, ingress: most(Permission, 256) });
export const AwsCredentials = Schema.Struct({
  accessKeyId: pattern(/^[A-Z0-9]{16,128}$/),
  secretAccessKey: Schema.Redacted(text(128)),
  sessionToken: Schema.Redacted(text(8192)),
  expiration: Count,
});
export type AwsCredentials = typeof AwsCredentials.Type;

const CostDay = Schema.Struct({ day: Day, estimated: Schema.Boolean, services: most(Schema.Struct({ service: text(256), amount: Schema.Finite }), 500) });
const RouteTable = Schema.Struct({ routeTableId: text(32), main: Schema.Boolean, subnetIds: most(SubnetId, 256), routes: most(Schema.Struct({ destination: text(64), target: text(64) }), 256) });

export class ActuatorRpcs extends RpcGroup.make(
  Rpc.make("RunBox", {
    payload: runBox,
    success: Schema.Struct({ instanceId: InstanceId, privateIp: Schema.NullOr(text(15)), publicIp: Schema.NullOr(text(15)), hibernation: Schema.Boolean }),
    error: refusals(KnownAwsErrors.RunBox),
  }),
  Rpc.make("RunHost", { payload: runHost, success: Schema.Struct({ instanceId: InstanceId }), error: refusals(KnownAwsErrors.RunHost) }),
  Rpc.make("RunParent", { payload: runParent, success: Schema.Struct({ instanceId: InstanceId }), error: refusals(KnownAwsErrors.RunParent) }),
  Rpc.make("StopInstance", {
    payload: { ...stopInstance, sendBefore: SendBefore },
    success: Schema.Struct({ hibernating: Schema.Boolean, refused: Schema.NullOr(text(128)) }),
    error: refusalsInTime(KnownAwsErrors.StopInstance),
  }),
  Rpc.make("StartInstance", { payload: { ...startInstance, sendBefore: SendBefore }, success: Schema.Literals(["started", "not-yet"]), error: refusalsInTime(KnownAwsErrors.StartInstance) }),
  Rpc.make("RebootInstances", { payload: rebootInstances, error: Refused }),
  Rpc.make("TerminateInstances", { payload: { ...terminateInstances, sendBefore: SendBefore }, error: refusalsInTime(KnownAwsErrors.None) }),
  Rpc.make("TagInstances", { payload: tagInstances, error: refusals(KnownAwsErrors.TagInstances) }),
  Rpc.make("CreateVolume", { payload: createVolume, success: Schema.Struct({ volumeId: VolumeId }), error: Refused }),
  Rpc.make("AttachVolume", { payload: attachVolume, error: Refused }),
  Rpc.make("DetachVolume", { payload: detachVolume, error: Refused }),
  Rpc.make("DeleteVolume", { payload: deleteVolume, success: Schema.Literals(["deleted", "in-use", "gone"]), error: Refused }),
  Rpc.make("ModifyVolume", { payload: modifyVolume, error: Refused }),
  Rpc.make("DryRun", { payload: { mutation: Ec2Mutation }, error: refusals(KnownAwsErrors.DryRun) }),
  Rpc.make("DescribeInstances", { payload: InstanceQuery, success: most(Instance, MAX_LISTED), error: refusals(KnownAwsErrors.DescribeInstances) }),
  Rpc.make("DescribeVolumes", { payload: VolumeQuery, success: most(Volume, MAX_LISTED), error: Refused }),
  Rpc.make("VolumeModifications", { payload: { volumeId: VolumeId }, success: most(VolumeModification, 100), error: Refused }),
  Rpc.make("VcpuUsage", { payload: { orgId: Schema.NullOr(OrgId) }, success: VcpuUsage, error: Refused }),
  Rpc.make("VcpuQuota", { success: Schema.Struct({ vcpus: Count }), error: Refused }),
  Rpc.make("DescribeSubnets", { success: most(Subnet, 8), error: Refused }),
  Rpc.make("DescribeSecurityGroup", { success: Schema.NullOr(SecurityGroup), error: Refused }),
  Rpc.make("DescribeRouteTables", { success: most(RouteTable, 200), error: refusals(KnownAwsErrors.DescribeRouteTables) }),
  Rpc.make("FederationInfo", { success: Schema.Struct({ enabled: Schema.Boolean }), error: Refused }),
  Rpc.make("PutParameter", { payload: { name: ParameterName, value: Schema.Redacted(text(8192)) }, error: Refused }),
  Rpc.make("DeleteParameters", { payload: { names: some(ParameterName, PARAMETER_DELETE_BATCH) }, error: Refused }),
  Rpc.make("DeleteChunks", {
    payload: { ids: some(ChunkId, CHUNK_DELETE_BATCH) },
    success: Schema.Struct({ removed: most(ChunkId, CHUNK_DELETE_BATCH), refused: most(Schema.Struct({ id: ChunkId, message: text(300) }), CHUNK_DELETE_BATCH) }),
    error: Refused,
  }),
  Rpc.make("ListChunks", { success: Schema.Struct({ any: Schema.Boolean }), error: Refused }),
  Rpc.make("BucketVersioning", { success: Schema.Struct({ status: Schema.Literals(["Enabled", "Suspended", ""]) }), error: Refused }),
  Rpc.make("BucketLifecycle", { success: Schema.Struct({ expiresNoncurrent: Schema.Boolean }), error: Refused }),
  Rpc.make("ProbeVersionDelete", { error: refusals(KnownAwsErrors.ProbeVersionDelete) }),
  Rpc.make("EnsureOrgSecurityGroup", { payload: { orgId: OrgId }, success: Schema.Struct({ groupId: SecurityGroupId }), error: Refused }),
  Rpc.make("DeleteSecurityGroup", { payload: { groupId: SecurityGroupId }, success: Schema.Literals(["deleted", "in-use"]), error: Refused }),
  Rpc.make("CostAndUsage", { payload: { start: Day, end: Day }, success: most(CostDay, 400), error: Refused }),
  Rpc.make("InstanceTypeOfferings", { payload: { region: Region, zoneId: ZoneId, instanceTypes: some(InstanceType, 100) }, success: most(InstanceType, 100), error: Refused }),
  Rpc.make("ImagesCredentials", {
    payload: { region: Region, hostId: Schema.Union([HostId, Schema.Literal("landing")]), keys: some(ObjectKey, MAX_FLEET_FILES) },
    success: AwsCredentials,
    error: Refused,
  }),
  Rpc.make("OrgS3Credentials", { payload: { orgId: OrgId }, success: AwsCredentials, error: Refused }),
  Rpc.make("AzureRunHost", { payload: azureRunHost, success: Schema.Struct({ principalId: Uuid }), error: Refused }),
  Rpc.make("AzureHosts", { payload: { location: AzureLocation, hostId: Schema.optionalKey(HostId), stage: Schema.optionalKey(text(256)) }, success: most(AzureHost, MAX_LISTED), error: Refused }),
  Rpc.make("AzureDeleteHost", { payload: azureHostRef, success: Schema.Literals(["deleted", "gone"]), error: Refused }),
  Rpc.make("AzureStopHost", { payload: azureHostRef, error: Refused }),
  Rpc.make("AzureStartHost", { payload: azureHostRef, success: Schema.Literals(["started", "not-yet"]), error: Refused }),
) {}

export type ActuatorOp = RpcGroup.Rpcs<typeof ActuatorRpcs>["_tag"];

export type Audit = "mutation" | "grant" | "read";
export type Serves = "both" | "hosted" | "selfHost" | "azure";
type Retry = "safe" | "unsent-only";

export const OPS: { readonly [K in ActuatorOp]: { readonly audit: Audit; readonly serves: Serves; readonly retry: Retry } } = {
  RunBox: { audit: "mutation", serves: "both", retry: "safe" },
  RunHost: { audit: "mutation", serves: "both", retry: "safe" },
  RunParent: { audit: "mutation", serves: "both", retry: "safe" },
  StopInstance: { audit: "mutation", serves: "both", retry: "unsent-only" },
  StartInstance: { audit: "mutation", serves: "both", retry: "safe" },
  RebootInstances: { audit: "mutation", serves: "both", retry: "unsent-only" },
  TerminateInstances: { audit: "mutation", serves: "both", retry: "safe" },
  TagInstances: { audit: "mutation", serves: "both", retry: "safe" },
  CreateVolume: { audit: "mutation", serves: "both", retry: "safe" },
  AttachVolume: { audit: "mutation", serves: "both", retry: "unsent-only" },
  DetachVolume: { audit: "mutation", serves: "both", retry: "unsent-only" },
  DeleteVolume: { audit: "mutation", serves: "both", retry: "safe" },
  ModifyVolume: { audit: "mutation", serves: "both", retry: "unsent-only" },
  DryRun: { audit: "read", serves: "both", retry: "safe" },
  DescribeInstances: { audit: "read", serves: "both", retry: "safe" },
  DescribeVolumes: { audit: "read", serves: "both", retry: "safe" },
  VolumeModifications: { audit: "read", serves: "both", retry: "safe" },
  VcpuUsage: { audit: "read", serves: "both", retry: "safe" },
  VcpuQuota: { audit: "read", serves: "both", retry: "safe" },
  DescribeSubnets: { audit: "read", serves: "both", retry: "safe" },
  DescribeSecurityGroup: { audit: "read", serves: "both", retry: "safe" },
  DescribeRouteTables: { audit: "read", serves: "both", retry: "safe" },
  FederationInfo: { audit: "read", serves: "selfHost", retry: "safe" },
  PutParameter: { audit: "mutation", serves: "selfHost", retry: "safe" },
  DeleteParameters: { audit: "mutation", serves: "selfHost", retry: "safe" },
  DeleteChunks: { audit: "mutation", serves: "selfHost", retry: "safe" },
  ListChunks: { audit: "read", serves: "selfHost", retry: "safe" },
  BucketVersioning: { audit: "read", serves: "selfHost", retry: "safe" },
  BucketLifecycle: { audit: "read", serves: "selfHost", retry: "safe" },
  ProbeVersionDelete: { audit: "mutation", serves: "selfHost", retry: "safe" },
  EnsureOrgSecurityGroup: { audit: "mutation", serves: "hosted", retry: "safe" },
  DeleteSecurityGroup: { audit: "mutation", serves: "hosted", retry: "safe" },
  CostAndUsage: { audit: "read", serves: "hosted", retry: "safe" },
  InstanceTypeOfferings: { audit: "read", serves: "hosted", retry: "safe" },
  ImagesCredentials: { audit: "grant", serves: "hosted", retry: "safe" },
  OrgS3Credentials: { audit: "grant", serves: "hosted", retry: "safe" },
  AzureRunHost: { audit: "mutation", serves: "azure", retry: "safe" },
  AzureHosts: { audit: "read", serves: "azure", retry: "safe" },
  AzureDeleteHost: { audit: "mutation", serves: "azure", retry: "safe" },
  AzureStopHost: { audit: "mutation", serves: "azure", retry: "safe" },
  AzureStartHost: { audit: "mutation", serves: "azure", retry: "safe" },
};

const Refusal = Schema.Struct({ _tag: text(128), message: Schema.optionalKey(Schema.String) });
export const AuditLine = Schema.Union([
  Schema.TaggedStruct("Mutation", {
    at: Count,
    op: text(64),
    orgId: Schema.NullOr(OrgId),
    request: Schema.String,
    outcome: Schema.Union([Schema.Struct({ ok: Schema.String }), Schema.Struct({ refused: Refusal })]),
  }),
  Schema.TaggedStruct("Grant", {
    at: Count,
    op: text(64),
    orgId: Schema.NullOr(OrgId),
    request: Schema.String,
    outcome: Schema.Union([Schema.Struct({ accessKeyId: Schema.String, expiration: Count }), Schema.Struct({ refused: Refusal })]),
  }),
  Schema.TaggedStruct("Refused", { at: Count, op: text(64), orgId: Schema.NullOr(OrgId), request: Schema.String, refused: Refusal }),
  Schema.TaggedStruct("Reads", { minute: Count, op: text(64), calls: Count, refused: Count }),
]);
export type AuditLine = typeof AuditLine.Type;

const Hello = Schema.Struct({
  instanceOperations: Schema.optionalKey(Schema.Boolean),
  operationDeadlines: Schema.optionalKey(Schema.Boolean),
  version: Version,
  ops: most(text(64), 256),
  config: ActuatorConfig,
  identity: Schema.String.check(Schema.isBetweenLength(1, 8192)),
});
export type ActuatorHello = typeof Hello.Type;

const Health = Schema.Struct({ startedAt: Count, calls: Count, refused: Count, limited: Count, lastError: Schema.NullOr(text(1000)) });

export class ActuatorCellRpcs extends RpcGroup.make(Rpc.make("Hello", { payload: Hello, error: HelloRefused }), Rpc.make("Health", { payload: Health }), Rpc.make("Draining")) {}
