// These values describe what Pi may do when a tool execution is interrupted.
export const toolRecovery = {
  read: { sturmRecovery: "read" },
  effect: { sturmRecovery: "effect" },
  receiptedWrite: { sturmRecovery: "receiptedWrite" },
} as const;
