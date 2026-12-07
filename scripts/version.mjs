// Release versions, shared by the release scripts (github-release, bump, ci-release, lib-release).
// No imports at all: the privileged release jobs run these scripts without `npm ci`, so nothing
// here may load from node_modules.

/** An exact release version, `1.2.3`: never `v1.2.3`, `latest`, a range or a prerelease. @param {unknown} v @returns {v is string} */
export const isVersion = (v) => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v);

/** Numeric order of release versions. @param {string} a @param {string} b */
export function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
