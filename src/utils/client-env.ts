// What a client module declares about the environment it reads (see src/roles.ts).
export interface ClientEnv {
  // Each inner list is one requirement, met when any of its names is set and non-empty.
  required: readonly (readonly string[])[];
  // Read when present; the client has a default or degrades without it.
  optional: readonly string[];
}
