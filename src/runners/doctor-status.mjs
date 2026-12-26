/** @import { DoctorCheck, DoctorStatus, RunnerPool } from './types.d.ts' */

/** What a missing install says when no pool on this node needs it. */
export const NOT_NEEDED = 'only needed to run pools on this node';

/**
 * How much a failed install check matters to the pools that need it: a
 * note when none does, a warning while they are stopped, and a failure once
 * one should run and cannot start.
 *
 * @param {RunnerPool[]} pools - The pools on this node that need the install
 * @returns {DoctorStatus} The status a failed install check gets
 */
const installNeed = pools => {
  if (pools.length === 0) {
    return 'info';
  }

  return pools.some(pool => pool.desired === 'running') ? 'fail' : 'warn';
};

/**
 * The install checks with each failure graded by what needs the install.
 * Only a missing part depends on the pools: a stale or unsafe one stays at
 * least a warning, and a note keeps its finding and says it is not needed.
 *
 * @param {DoctorCheck[]} checks - The install's checks
 * @param {RunnerPool[]} pools - The pools on this node that need it
 * @returns {DoctorCheck[]} The graded checks
 */
export const gradeInstall = (checks, pools) => {
  const need = installNeed(pools);

  return checks.map(({ stale, ...item }) => {
    if (item.ok || need === 'fail') {
      return item;
    }

    if (stale) {
      return { ...item, ok: true, status: 'warn' };
    }

    return {
      ...item,
      ok: true,
      status: need,
      detail: need === 'info' ? `${item.detail}; ${NOT_NEEDED}` : item.detail,
    };
  });
};

/**
 * A check with its status filled in from whether it passed.
 *
 * @param {DoctorCheck} item - The check
 * @returns {DoctorCheck & { status: DoctorStatus }} The check with a status
 */
export const withStatus = item => ({
  ...item,
  status: item.status ?? (item.ok ? 'ok' : 'fail'),
});

/**
 * Whether a script root runs for the units is there and current, told by
 * the line a current one carries.
 *
 * @param {string} name - What is checked
 * @param {string | null} text - What is installed, or null when nothing
 * @param {{ mark: string, old: string, again: string }} expected - The line
 * a current one carries, what one without it lacks, and the command that
 * installs it
 * @returns {DoctorCheck} The check
 */
export const markedCheck = (name, text, { mark, old, again }) => {
  if (text === null) {
    return { name, ok: false, detail: `missing: run sudo ${again} again` };
  }

  return text.includes(mark)
    ? { name, ok: true, detail: 'current' }
    : {
        name,
        ok: false,
        detail: `${old}: run sudo ${again} again`,
        stale: true,
      };
};

/**
 * A check whose detail depends on the outcome.
 *
 * @param {string} name - What was checked
 * @param {boolean} ok - Whether it passed
 * @param {[string, string]} details - What to say when it passed, and when
 * not
 * @returns {DoctorCheck} The check
 */
export const check = (name, ok, [passed, failed]) => ({
  name,
  ok,
  detail: ok ? passed : failed,
});
/** A damaged manifest is stale, while a missing one may be intentional.
 * @template T
 * @param {string} name - Installation label
 * @param {()=>Promise<T|null>} read - Provider's reader
 * @param {(manifest:T|null)=>[string,string]} details - Diagnostic wording
 * @returns {Promise<{manifest:T|null,check:DoctorCheck}>} Manifest and result
 */
export const diagnoseManifest = async (name, read, details) => {
  try {
    const manifest = await read();
    return {
      manifest,
      check: check(name, manifest !== null, details(manifest)),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      manifest: null,
      check: { ...check(name, false, ['', message]), stale: true },
    };
  }
};
