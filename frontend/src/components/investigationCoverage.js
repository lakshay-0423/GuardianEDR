export const coverage = {
  PROCESS: 'Short-lived processes can be missed by WMI. Enrichment is best effort and PIDs can be reused.',
  FILE: 'Collection covers configured watched roots. Watcher overflow can lose observations and reconciliation has limits.',
  NETWORK: 'Sampled endpoint metadata can miss short-lived connections. UDP bindings do not establish traffic. Packet contents are unavailable.',
  WINDOWS_SECURITY: 'Coverage is limited to event 4688 and depends on audit policy and channel access. There is no persistent bookmark recovery or historical replay.',
};
