// Version 2 adds immutable rationale without altering version 1 definitions.
const policies = {
  process: {
    basename: ['A configured basename is a limited-impact indicator.', 'Unrelated executables share basenames.', 'Process polling and tracing can miss short-lived activity.', 'Compare the source observation with authorized software and maintenance.'],
    'image-path': ['A scoped path match warrants contextual review.', 'An exact observed path adds location context.', 'Path enrichment can be unavailable and aliases can differ.', 'Review the original path against the authorized endpoint software inventory.'],
    'parent-child': ['A configured observed pair warrants contextual review.', 'Two observed names provide context with basename and PID reuse ambiguity.', 'Creator lookup is best effort and does not establish historical lineage.', 'Compare the pair with expected launchers, installers and administrative tasks.'],
  },
  file: {
    'created-name': ['A configured filename is a limited-impact indicator.', 'Unrelated files can have an identical name.', 'Only watched roots contribute and buffer overflow can leave gaps.', 'Review the watched path and expected saves or installations.'],
    'protected-path': ['A configured policy path was observed changing.', 'An exact path supports identification of the observed policy target.', 'Watcher callbacks can repeat or be lost and file attribution is unavailable.', 'Check whether editing, updates, backup or synchronization were expected.'],
    'rename-pair': ['A configured single-file rename warrants contextual review.', 'Both observed paths and destination extension give specific rename evidence.', 'The watcher can miss operations and supplies no content evidence.', 'Compare both paths against expected editing, synchronization and maintenance.'],
  },
  network: {
    'remote-ip': ['A configured remote indicator warrants contextual review.', 'Address matches have limited attribution under NAT, VPNs and shared hosting.', 'Polling can miss connections and provides no traffic direction or protocol payload.', 'Review the sampled peer against the approved policy provenance and endpoint context.'],
    listener: ['A configured local binding is a low-impact policy observation.', 'Local socket metadata supports the observed binding.', 'Listener metadata does not establish reachability or remote activity.', 'Compare the binding with expected service configuration and authorized routing context.'],
    'process-binding': ['A configured process binding warrants contextual review.', 'The sampled binding and reported process name provide context.', 'Process names can be absent or ambiguous and UDP exposes only the local binding.', 'Review the owning service and expected local socket configuration.'],
  },
  security: {
    basename: ['A configured audit basename is a limited-impact indicator.', 'Windows recorded process creation and the basename has limited identity specificity.', 'Coverage depends on effective Success auditing and channel access. History is unavailable.', 'Compare the source 4688 observation with authorized process execution.'],
    'creator-child': ['A configured audit creator and child pair warrants contextual review.', 'Reported names provide context with basename ambiguity.', 'Creator names require available version 2 metadata. PID reuse limits correlation.', 'Review both reported names against expected installers and administrative activity.'],
  },
};

const explanationPolicy = (family, pattern, version) => {
  if (version === 1) return {};
  const [severityRationale, confidenceRationale, limitations, guidance] = policies[family][pattern];
  return { explanationPolicy: { severityRationale, confidenceRationale, limitations, guidance } };
};

module.exports = { explanationPolicy };
