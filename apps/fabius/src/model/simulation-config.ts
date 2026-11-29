/** Screening count for linked pairs and the default for quick local audits. */
export const POOL_EV_SAMPLES_PER_SCENARIO = 4096;

/** Every single-entry candidate is evaluated at full precision. */
export const SINGLE_EV_SAMPLES_PER_SCENARIO = 131_072;

/** Linked decisions rerun statistically plausible pairs after screening every pair. */
export const LINKED_EV_REFINEMENT_SAMPLES_PER_SCENARIO = 131_072;
export const LINKED_EV_REFINEMENT_STANDARD_ERRORS = 2;
export const LINKED_EV_REFINEMENT_MAX_CANDIDATES = 64;
