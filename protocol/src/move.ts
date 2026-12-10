export const MOVE_PROTOCOL = 5;

export const MOVE_PORT_NBD = 14652;
export const MOVE_PORT_IMAGE = 14653;
export const MOVE_PORT_STATUS = 14654;
export const MOVE_PORT_VERDICT = 14655;

export const MOVE_REGION_SECTORS = 1024;

export const STAGE_AT = 2 ** 20;
export const STAGE_MAGIC = "TSTAGE01";

export const MOVE_SLOTS = ["dummy", "root", "swap", "dummy", "dummy", "home", "net"] as const;
export type MoveSlot = (typeof MOVE_SLOTS)[number];
const BOX_SLOTS = MOVE_SLOTS.filter((role) => role !== "dummy");
export const moveGuestDevice = (role: "root" | "swap" | "home", pci = false): string =>
  pci ? `virtio-pci:0000:00:${(MOVE_SLOTS.indexOf(role) + 1).toString(16).padStart(2, "0")}.0` : `virtio:${BOX_SLOTS.indexOf(role)}`;

const PCI_ROOT = "[0-9a-f]{2}-[0-9a-f]{2}(?: (?:mem|io) [0-9a-f]{1,16}-[0-9a-f]{1,16}){0,8}";
export const PCI_ROOTS = new RegExp(`^${PCI_ROOT}(?:\n${PCI_ROOT}){0,7}$`);
