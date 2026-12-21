import { formatTime } from '../format.mjs';
import { homePrefix } from './daemon.mjs';

/** @import { CommandContext, InitReport, Output } from '../types.d.ts' */

/**
 * Prints what was written, migrated, seeded and installed.
 *
 * @param {Output} out - The output
 * @param {InitReport} report - What init did
 * @returns {void}
 */
const printChanges = (out, report) => {
  out.success(`config ${report.config}: ${report.configFile}`);

  if (report.masterKey.created) {
    out.warn(
      `created a new master key at ${report.masterKey.file}: back it up, secrets are unreadable without it`
    );
  }

  if (report.migrations.length > 0) {
    out.success(`store migrated (${report.migrations.join(', ')})`);
  }

  const seeded = Object.entries(report.seeded)
    .filter(([, names]) => names.length > 0)
    .map(([kind, names]) => `${kind}: ${names.join(', ')}`);

  if (seeded.length > 0) {
    out.success(`seeded ${seeded.join('; ')}`);
  }

  if (report.settings.length > 0) {
    out.success(`settings: ${report.settings.join(', ')}`);
  }
};

/**
 * Prints the installed agent CLIs and systemd unit.
 *
 * @param {Output} out - The output
 * @param {InitReport} report - What init did
 * @returns {void}
 */
const printInstalls = (out, report) => {
  for (const agent of report.agents) {
    if (agent.ok) {
      out.success(`${agent.agent} ${agent.version ?? ''} at ${agent.binary}`);
    } else {
      out.error(`${agent.agent} install failed: ${agent.error}`);
    }
  }

  const { service } = report;

  if (!service) {
    return;
  }

  out.success(`systemd ${service.scope} unit ${service.file}: ${service.path}`);

  if (service.systemctl && !service.systemctl.ok) {
    out.warn(`systemctl failed: ${service.systemctl.detail}`);
  }
};

/**
 * Prints the dashboard URL and how to register the first passkey.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitReport} report - What init did
 * @returns {void}
 */
const printDashboard = ({ out, io }, report) => {
  out.line(`Dashboard: ${out.style('bold', report.dashboardUrl)}`);

  if (report.setupCode) {
    const expires = out.style(
      'dim',
      `(expires ${formatTime(report.setupCode.expiresAt)})`
    );

    out.line(
      `Setup code: ${out.style('bold', report.setupCode.code)} ${expires}`
    );
  } else if (report.setupCompleted) {
    if (report.wizard) {
      out.line(
        report.wizard.completedAt === null
          ? `Resume setup at #/setup/${report.wizard.step ?? 'providers'}`
          : 'setup complete'
      );
    }
    const vespiary = `${homePrefix(report.home, io.env)}vespiary`;

    out.line(
      out.style(
        'dim',
        `You can add passkeys with \`${vespiary} people invite <name>\`.`
      )
    );
  }
};

/**
 * Prints the init report for humans.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitReport} report - What init did
 * @returns {void}
 */
export const printReport = (ctx, report) => {
  const { out } = ctx;

  for (const warning of report.warnings) {
    out.warn(warning);
  }

  printChanges(out, report);
  printInstalls(out, report);
  out.line();

  if (report.mode !== 'satellite') {
    printDashboard(ctx, report);
  }

  if (report.next.length === 0) {
    return;
  }

  out.line();
  out.line('Next:');

  for (const step of report.next) {
    out.line(`  - ${step}`);
  }
};
