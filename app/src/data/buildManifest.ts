/**
 * Which build this page is — the frontend's quarter of the one build ID every
 * artifact of a build carries (specification `01M21RJYQP`, decision 4).
 *
 * `app/vite.config.ts` substitutes the manifest document for
 * `__ORK_BUILD_MANIFEST__` at build time, exactly the way
 * `scripts/bundle-resources.mjs` substitutes it into the CLI and daemon
 * bundles. A page therefore names its build without asking anyone: not the
 * chassis that loaded it, and certainly not an environment variable, which is
 * the one thing two different installations on a machine reliably share.
 *
 * There is no fallback to `dev` here. An unidentified page reports the
 * `UNIDENTIFIED_BUILD` manifest, whose ID is refused at the daemon's handshake
 * like any other artifact that cannot say what it is.
 */
import { UNIDENTIFIED_BUILD, parseBuildManifest, type BuildManifest } from '@ork/core/types';

declare const __ORK_BUILD_MANIFEST__: string | undefined;

function resolve(): BuildManifest {
  // `typeof` guard: in a build where the define did not land, the identifier
  // does not exist and a bare reference throws at module evaluation — which
  // would take the whole page down rather than report an unknown build.
  if (typeof __ORK_BUILD_MANIFEST__ !== 'string') return UNIDENTIFIED_BUILD;
  return parseBuildManifest(__ORK_BUILD_MANIFEST__) ?? UNIDENTIFIED_BUILD;
}

/** This page's manifest. Constant for the life of the document. */
export const appBuild: BuildManifest = resolve();

/** This page's build ID — what the daemon's handshake compares. */
export const appBuildId: string = appBuild.id;
