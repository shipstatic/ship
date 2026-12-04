/**
 * @file Subject: `src/node/cli/index.ts` — the command tree, driven IN-PROCESS
 * via `buildProgram()` against the per-file mock server.
 *
 * This is the tier that makes the 917-line entry measurable: the child
 * process tier (`smoke.test.ts`) proves the same tree through the real
 * binary but is invisible to V8. Everything here observes only public
 * behaviour — argv in; stdout, stderr, exit code, and mock-server state out.
 *
 * Formatter internals (tables, CTA wording) are pinned in
 * `formatters.unit.test.ts` / `utils.unit.test.ts`; this file asserts the
 * WIRING: which command reaches which endpoint with which options, and how
 * outcomes surface across text / `--json` / `-q` modes.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { API_KEY, DEPLOY_TOKEN, ErrorType } from '@shipstatic/types';
import { describe, expect, it } from 'vitest';
import { A_RECORD_IP, CNAME_TARGET, deploymentId } from '../../fixtures/builders';
import { mockState } from '../../mocks/server';
import { runProgram } from './harness';

const DEMO_SITE = path.resolve(__dirname, '../../fixtures/demo-site');
/** A client-rendered app: an empty shell and its script. */
const SPA_SITE = path.resolve(__dirname, '../../fixtures/spa-site');
/** Everything under one `dist/`, so path detection has a prefix to lift. */
const NESTED_SITE = path.resolve(__dirname, '../../fixtures/nested-site');

/** The seeded deployment (`tests/mocks/state.ts`) — `brave-otter-a1b2c3d.…`. */
const SEEDED = deploymentId();
const SEEDED_SLUG = SEEDED.split('.')[0];

describe('CLI command tree (in-process)', () => {
  // ---------------------------------------------------------------------------
  // Help & version
  // ---------------------------------------------------------------------------

  describe('help and version', () => {
    it('prints help and exits 0 with no arguments', async () => {
      const result = await runProgram([]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('USAGE');
      expect(result.stdout).toContain('ship deployments upload <path>');
    });

    it('prints the same front page for --help and -h', async () => {
      for (const args of [['--help'], ['-h']]) {
        const result = await runProgram(args);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('USAGE');
      }
    });

    it('subcommand --help renders native scoped help, not the front page', async () => {
      const result = await runProgram(['domains', '--help']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/^Usage: ship domains/);
      expect(result.stdout).not.toContain('Please report any issues');
    });

    it('prints scoped help rather than a parse error when --help follows a missing argument', async () => {
      const result = await runProgram(['deployments', 'upload', '--help']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/^Usage: ship deployments upload/);
      expect(result.stderr).toBe('');
    });

    it('prints the package version for --version and -V', async () => {
      for (const args of [['--version'], ['-V']]) {
        const result = await runProgram(args);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
      }
    });

    it('ship help is the same one page — it must never resolve credentials', async () => {
      // Before 2026-07-27 `ship help` fell into the deploy shortcut: it
      // loaded the config file, resolved credentials, and on a machine with
      // a legacy `.shiprc` printed a config ERROR instead of help.
      const result = await runProgram(['help'], { anonymous: true });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('USAGE');
      expect(result.stderr).toBe('');
    });

    it("ship help <command> renders that command's native scoped help", async () => {
      const result = await runProgram(['help', 'deployments']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/^Usage: ship deployments/);
      expect(result.stdout).toContain('upload');
    });
  });

  // ---------------------------------------------------------------------------
  // ping / whoami / account
  // ---------------------------------------------------------------------------

  describe('ping and account', () => {
    it('ping succeeds against the mock server', async () => {
      const result = await runProgram(['ping']);
      expect(result.exitCode).toBe(0);
    });

    it('ping -q produces no stdout', async () => {
      const result = await runProgram(['-q', 'ping']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('');
    });

    it('ping exits 1 when the API does not answer', async () => {
      // The exit code IS the result — `ship ping && …` must not proceed when
      // the API is unreachable. This drove a bespoke server answering
      // `{ success: false }` until 2026-07-29: a shape the real API cannot
      // produce, invented to reach a branch that guarded a constant. The
      // honest failure is transport, and it needs no fixture — an unroutable
      // port refuses the connection.
      const result = await runProgram(['--api-url', 'http://127.0.0.1:9', 'ping']);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('network error');
    });

    it('whoami prints the account email', async () => {
      const result = await runProgram(['whoami']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('test@example.com');
    });

    it('whoami --json returns the account object', async () => {
      const result = await runProgram(['--json', 'whoami']);
      expect(result.exitCode).toBe(0);
      const account = JSON.parse(result.stdout.trim());
      expect(account.email).toBe('test@example.com');
      expect(account.plan).toBe('free');
    });

    it('account get is the same surface as whoami', async () => {
      const whoami = await runProgram(['--json', 'whoami']);
      const accountGet = await runProgram(['--json', 'account', 'get']);
      expect(accountGet.exitCode).toBe(0);
      expect(JSON.parse(accountGet.stdout.trim())).toEqual(JSON.parse(whoami.stdout.trim()));
    });

    it('anonymous whoami fails with the credential hint, exit 1', async () => {
      const result = await runProgram(['whoami'], { anonymous: true });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toLowerCase()).toMatch(/token|authentication/);
    });
  });

  // ---------------------------------------------------------------------------
  // Deploy — shortcut and explicit command
  // ---------------------------------------------------------------------------

  describe('deploy', () => {
    it('deploys a directory via the shortcut (--json)', async () => {
      const result = await runProgram(['--json', DEMO_SITE]);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.deployment).toMatch(/^mock-deploy-\d{3}\.shipstatic\.com$/);
      expect(output.via).toBe('cli');
      expect(output.labels).toEqual([]);
    });

    it('deploys via the explicit command with identical result shape', async () => {
      const shortcut = await runProgram(['--json', DEMO_SITE, '--label', 'parity-check']);
      const explicit = await runProgram([
        '--json',
        'deployments',
        'upload',
        DEMO_SITE,
        '--label',
        'parity-check',
      ]);
      expect(shortcut.exitCode).toBe(0);
      expect(explicit.exitCode).toBe(0);
      const a = JSON.parse(shortcut.stdout.trim());
      const b = JSON.parse(explicit.stdout.trim());
      expect(a.labels).toEqual(b.labels);
      expect(a.via).toEqual(b.via);
    });

    it('quiet mode prints exactly the deployment hostname', async () => {
      const result = await runProgram(['-q', DEMO_SITE]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toMatch(/^mock-deploy-\d{3}\.shipstatic\.com$/);
    });

    it('-q takes precedence over --json', async () => {
      const result = await runProgram(['-q', '--json', DEMO_SITE]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toMatch(/^mock-deploy-\d{3}\.shipstatic\.com$/);
      expect(result.stdout).not.toContain('{');
    });

    it('text mode reports the uploaded deployment and its details', async () => {
      const result = await runProgram([DEMO_SITE]);
      expect(result.exitCode).toBe(0);
      // The sentence names the CANONICAL KEY, the same identifier `-q` pipes
      // and `--json` carries; the URL is a field of the deployment and is
      // printed on its own row in the details block below.
      expect(result.stdout).toMatch(/^mock-deploy-\d{3}\.shipstatic\.com deployment uploaded/);
      expect(result.stdout).toContain('url:');
      expect(result.stdout).toContain('status:');
    });

    it('a nonexistent path that looks like a path is reported as not found, by name', async () => {
      const result = await runProgram(['./no-such-directory-here']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('couldn\'t find "./no-such-directory-here"');
    });

    it('accepts --no-path-detect and --no-spa-detect', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--no-path-detect', '--no-spa-detect']);
      expect(result.exitCode).toBe(0);
    });

    // -------------------------------------------------------------------------
    // The detection flags, under the names Commander actually gives them.
    //
    // `--no-path-detect` and `--no-spa-detect` were declared as `noPathDetect` /
    // `noSpaDetect` and read under those names until 2026-08-12 — Commander
    // stores the POSITIVE key for a `--no-x` flag, so both parsed cleanly and
    // did NOTHING, in both spellings. The test above is the one that let it
    // live: it asserted exit 0, which a dead flag also produces.
    //
    // The observable is `config` — the API sets it from a `ship.json` at the
    // deploy root, and the mock derives it the same way. So both flags become
    // visible through the wire's own field rather than through a probe.
    // -------------------------------------------------------------------------
    describe.each([
      ['shortcut', [] as string[]],
      ['deployments upload', ['deployments', 'upload']],
    ])('%s: the detection flags do something', (_form, verb) => {
      const configOf = async (...args: string[]) => {
        const result = await runProgram(['--json', ...verb, ...args]);
        expect(result.exitCode).toBe(0);
        return JSON.parse(result.stdout.trim()).config;
      };

      it("gets the platform's ship.json when the platform answers yes", async () => {
        mockState().isSPA = true;
        expect(await configOf(SPA_SITE)).toBe(true);
      });

      it('ships none when the platform answers no', async () => {
        expect(await configOf(SPA_SITE)).toBe(false);
      });

      it('--no-spa-detect sends the opt-out, so no config whatever the answer', async () => {
        mockState().isSPA = true;
        expect(await configOf(SPA_SITE, '--no-spa-detect')).toBe(false);
      });

      it("lifts dist/ to the root, so the site's own ship.json is found", async () => {
        expect(await configOf(NESTED_SITE)).toBe(true);
      });

      it('--no-path-detect keeps the prefix, so the site has no home page and is refused', async () => {
        const result = await runProgram([...verb, NESTED_SITE, '--no-path-detect']);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(
          "there's no index.html at the top of your site. It's the page visitors see first, so your site needs one. There's one in dist/. If that's your site, publish that folder instead",
        );
      });
    });

    it('anonymous deploy carries the claim URL (--json keeps it for scripts)', async () => {
      const result = await runProgram(['--json', DEMO_SITE], { anonymous: true });
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.claim).toMatch(
        new RegExp(`^https://my\\.shipstatic\\.com/claim/[a-f0-9]{${API_KEY.HEX_LENGTH}}$`),
      );
      expect(output.expires).toBeGreaterThan(output.created);
    });

    it('credentialed deploy carries no claim', async () => {
      const result = await runProgram(['--json', DEMO_SITE]);
      const output = JSON.parse(result.stdout.trim());
      expect(output.claim).toBeUndefined();
      expect(output.expires).toBeNull();
    });
  });

  describe('deploy: via field', () => {
    it('defaults via to cli', async () => {
      const result = await runProgram(['--json', DEMO_SITE]);
      expect(JSON.parse(result.stdout.trim()).via).toBe('cli');
    });

    it('SHIP_VIA overrides via (subprocess integrations like the GitHub Action)', async () => {
      const result = await runProgram(['--json', DEMO_SITE], { env: { SHIP_VIA: 'git' } });
      expect(JSON.parse(result.stdout.trim()).via).toBe('git');
    });

    it('an empty SHIP_VIA falls back to cli', async () => {
      const result = await runProgram(['--json', DEMO_SITE], { env: { SHIP_VIA: '' } });
      expect(JSON.parse(result.stdout.trim()).via).toBe('cli');
    });
  });

  describe('deploy: labels', () => {
    it('sends a single --label', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--label', 'production']);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.trim()).labels).toEqual(['production']);
    });

    it('preserves order across repeated --label flags', async () => {
      const result = await runProgram([
        '--json',
        DEMO_SITE,
        '--label',
        'first',
        '--label',
        'second',
        '--label',
        'third',
      ]);
      expect(JSON.parse(result.stdout.trim()).labels).toEqual(['first', 'second', 'third']);
    });

    it('accepts separator characters the platform allows', async () => {
      const result = await runProgram([
        '--json',
        DEMO_SITE,
        '--label',
        'release-2024',
        '--label',
        'version_1.0.0',
      ]);
      expect(JSON.parse(result.stdout.trim()).labels).toEqual(['release-2024', 'version_1.0.0']);
    });

    it('filters empty strings out of a mixed label list', async () => {
      const result = await runProgram([
        '--json',
        DEMO_SITE,
        '--label',
        '',
        '--label',
        'production',
      ]);
      expect(JSON.parse(result.stdout.trim()).labels).toEqual(['production']);
    });

    it('rejects labels shorter than 3 characters before any request (SDK boundary)', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--label', 'ab']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toContain('at least 3 characters');
    });

    it('rejects more than 10 labels before any request (SDK boundary)', async () => {
      const labels = Array.from({ length: 11 }, (_, i) => [
        '--label',
        `label${String(i + 1).padStart(2, '0')}`,
      ]).flat();
      const result = await runProgram(['--json', DEMO_SITE, ...labels]);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toContain('Maximum 10 labels');
    });
  });

  describe('deploy: password', () => {
    it('forwards an empty --password to the validator (no silent drop)', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--password', '']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toContain('between 6 and 128 characters');
    });

    it('rejects --password shorter than 6 characters', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--password', 'short']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toContain('between 6 and 128 characters');
    });

    it('rejects --password longer than 128 characters', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--password', 'a'.repeat(129)]);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toContain('between 6 and 128 characters');
    });

    it('accepts --password at the minimum length and the server records it', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--password', 'abcdef']);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.trim()).password).toBe(true);
    });

    it('treats an empty SHIP_PASSWORD env var as unset (CI/Docker convention)', async () => {
      const result = await runProgram(['--json', DEMO_SITE], { env: { SHIP_PASSWORD: '' } });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.trim()).password).toBe(false);
    });
  });

  describe('deploy: --ttl', () => {
    // Both spellings, because `withDeployOptions` declares the flag once and
    // applies it twice — the same pattern the `--domain` suite uses, and the
    // reason the two registrations cannot drift.
    const SPELLINGS: Array<[string, string[]]> = [
      ['shortcut', [DEMO_SITE]],
      ['deployments upload', ['deployments', 'upload', DEMO_SITE]],
    ];

    it.each(SPELLINGS)('%s: the platform stamps expires from the duration', async (_f, argv) => {
      const result = await runProgram(['--json', ...argv, '--ttl', '3600']);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      // The wire carries a DURATION and the server answers with the INSTANT.
      expect(output.expires).toBe(output.created + 3600);
    });

    it.each([
      ['bare seconds', '3600', 3600],
      ['seconds suffix', '90s', 90],
      ['minutes', '30m', 1800],
      ['hours', '1h', 3600],
      ['days', '7d', 604_800],
    ])('accepts %s', async (_label, spelling, seconds) => {
      // One grammar, and `tokens create --ttl` speaks it too. The suffix is a
      // spelling `parseTtl` owns; the wire only ever sees a number.
      const result = await runProgram(['--json', DEMO_SITE, '--ttl', spelling as string]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.expires - output.created).toBe(seconds);
    });

    it('leaves a deploy that asks for nothing forever', async () => {
      const result = await runProgram(['--json', DEMO_SITE]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.trim()).expires).toBeNull();
    });

    it('refuses a non-duration before any request, naming the grammar', async () => {
      const before = mockState().deployments.length;
      const result = await runProgram(['--json', DEMO_SITE, '--ttl', 'abc']);

      expect(result.exitCode).toBe(1);
      expect(result.stderr.toLowerCase()).toContain('duration');
      expect(mockState().deployments).toHaveLength(before);
    });

    it('refuses an out-of-range duration in the shared rule’s words', async () => {
      // `parseTtl` accepts the SPELLING and `validateTtl` judges the RANGE, so
      // the refusal reads the same here, in the SDK and at the API.
      const result = await runProgram(['--json', DEMO_SITE, '--ttl', '0']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toMatch(/between 1 and 31536000/);
    });

    it('refuses without a credential, before uploading', async () => {
      // The second flag that needs a token, for the same reason `--domain`
      // does: both promise something past the upload. Ordering is the point —
      // a deploy that ran here would have minted a public, expiring,
      // claimable deployment as the side effect of a failed authenticated
      // intent.
      const before = mockState().deployments.length;
      const result = await runProgram(['--json', DEMO_SITE, '--ttl', '1h'], { anonymous: true });

      expect(result.exitCode).toBe(1);
      expect(mockState().deployments).toHaveLength(before);

      const envelope = JSON.parse(result.stderr.trim());
      expect(envelope.error).toBe(ErrorType.Config);
      expect(envelope.status).toBeUndefined();
      expect(envelope.message).toContain('--ttl');
      expect(envelope.message).toContain('SHIP_TOKEN');
    });

    it('is refused on a command that cannot read it — the flag law, for free', async () => {
      // `--ttl` is declared on the deploy shortcut, which IS the program, so
      // Commander recognises it everywhere. `assertFlagsApply` is what stops
      // it being silently dropped in front of a command that owns no such
      // flag; this row costs nothing and proves the new flag inherited it.
      const result = await runProgram(['--json', '--ttl', '1h', 'domains', 'list']);

      expect(result.exitCode).toBe(1);
      const envelope = JSON.parse(result.stderr.trim());
      expect(envelope.error).toBe(ErrorType.Validation);
      expect(envelope.message).toContain('--ttl');
    });
  });

  describe('deploy: idempotency', () => {
    // The env var is the CLI's whole surface for the SDK's `idempotencyKey`
    // (there is no flag), and the consumer it exists for is an integration
    // shelling out to `ship` — the GitHub Action, which derives one key per
    // workflow run so a re-run replays rather than deploys twice.
    it('SHIP_IDEMPOTENCY_KEY replays the first deployment instead of deploying twice', async () => {
      const first = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: 'owner/repo-1658821493-deploy' },
      });
      const second = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: 'owner/repo-1658821493-deploy' },
      });
      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      expect(JSON.parse(second.stdout.trim()).deployment).toBe(
        JSON.parse(first.stdout.trim()).deployment,
      );
    });

    it('keys the attempt, not the tool — two keys are two deployments', async () => {
      const first = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: 'owner/repo-1-deploy' },
      });
      const second = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: 'owner/repo-2-deploy' },
      });
      expect(JSON.parse(second.stdout.trim()).deployment).not.toBe(
        JSON.parse(first.stdout.trim()).deployment,
      );
    });

    it('treats an empty SHIP_IDEMPOTENCY_KEY as unset (CI/Docker convention)', async () => {
      // An unset CI variable must not collapse every deploy in the job into
      // one replay — the failure would be silent and would return the wrong
      // site's URL.
      const first = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: '' },
      });
      const second = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: '' },
      });
      expect(JSON.parse(second.stdout.trim()).deployment).not.toBe(
        JSON.parse(first.stdout.trim()).deployment,
      );
    });

    it('refuses an over-long key before any request (the SDK boundary relays)', async () => {
      const result = await runProgram(['--json', DEMO_SITE], {
        env: { SHIP_IDEMPOTENCY_KEY: 'x'.repeat(257) },
      });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr.trim()).message).toContain('at most 256 characters');
    });
  });

  // ---------------------------------------------------------------------------
  // Deploy + link, one command
  // ---------------------------------------------------------------------------

  describe('deploy: --domain', () => {
    /**
     * BOTH spellings, every time. They register the same action function, so
     * parity is structural — but the flag is the reason that function exists,
     * so it is the one place worth asserting rather than assuming.
     */
    const FORMS: Array<[string, string[]]> = [
      ['shortcut', [DEMO_SITE]],
      ['deployments upload', ['deployments', 'upload', DEMO_SITE]],
    ];

    const deployTo = (form: string[], domain: string, ...flags: string[]) =>
      runProgram([...flags, ...form, '--domain', domain]);

    it.each(FORMS)('%s: answers as the domain it created', async (form, argv) => {
      const domain = `www.${form.replace(/\s/g, '-')}-create.com`;
      const result = await deployTo(argv, domain, '--json');

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      // The DomainSetResult, exactly as `domains set --json` answers — the
      // linked deployment is `.deployment`, per the entity.
      expect(output.domain).toBe(domain);
      expect(output.deployment).toMatch(/^mock-deploy-\d{3}\.shipstatic\.com$/);
      expect(output.links).toBe(1);
      // Internals stay internal here too: one law, not a per-command habit.
      expect(output.isCreate).toBeUndefined();
      expect(output._dnsRecords).toBeUndefined();
      expect(output._shareUrl).toBeUndefined();
    });

    it.each(FORMS)('%s: -q prints the domain, not the deployment', async (form, argv) => {
      const domain = `www.${form.replace(/\s/g, '-')}-quiet.com`;
      const result = await deployTo(argv, domain, '-q');

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(domain);
    });

    it.each(FORMS)('%s: refuses without a credential, before uploading', async (_form, argv) => {
      const before = mockState().deployments.length;
      const result = await runProgram(['--json', ...argv, '--domain', 'www.keyless.com'], {
        anonymous: true,
      });

      expect(result.exitCode).toBe(1);
      // The ordering assertion, and the reason the preflight exists: a deploy
      // that ran here would have minted a public, expiring, claimable
      // deployment as the side effect of a failed authenticated intent.
      expect(mockState().deployments).toHaveLength(before);

      const envelope = JSON.parse(result.stderr.trim());
      expect(envelope.error).toBe(ErrorType.Config);
      // Statusless: nothing was exchanged, so there is no HTTP fact to report.
      expect(envelope.status).toBeUndefined();
      // It names the flag, because the same deploy without it works fine.
      expect(envelope.message).toContain('--domain');
      expect(envelope.message).toContain('SHIP_TOKEN');
    });

    it.each(FORMS)('%s: --ttl and --domain are refused together', async (_form, argv) => {
      // A domain is a commitment; a deadline is its opposite, and the API
      // refuses to link any deployment carrying an expiry. The combination
      // therefore cannot succeed — the only question is whether the user
      // learns that before or after paying for an upload.
      const before = mockState().deployments.length;
      const result = await runProgram([
        '--json',
        ...argv,
        '--ttl',
        '1h',
        '--domain',
        'www.conflict.com',
      ]);

      expect(result.exitCode).toBe(1);
      expect(mockState().deployments).toHaveLength(before);

      const envelope = JSON.parse(result.stderr.trim());
      // Statusless `Validation`: this is the CLI's own grammar and no API
      // judged it — see CLAUDE.md, "What a status means".
      expect(envelope.error).toBe(ErrorType.Validation);
      expect(envelope.status).toBeUndefined();
      expect(envelope.message).toContain('--ttl');
      expect(envelope.message).toContain('--domain');
    });

    it('text prints two beats: the deployment, then the domain', async () => {
      const result = await runProgram([DEMO_SITE, '--domain', 'www.two-beats.com']);
      expect(result.exitCode).toBe(0);

      const deployed = result.stdout.indexOf('deployment uploaded');
      const linked = result.stdout.indexOf('www.two-beats.com domain created');
      expect(deployed).toBeGreaterThanOrEqual(0);
      expect(linked).toBeGreaterThan(deployed);
      // Beat one is the SENTENCE alone — the details block belongs to the
      // answer, which is the domain.
      expect(result.stdout).not.toContain('screenshot:');
    });

    it('a new custom domain carries the same first-link DNS enrichment', async () => {
      const result = await runProgram([DEMO_SITE, '--domain', 'www.enriched.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(A_RECORD_IP);
      expect(result.stdout).toContain(CNAME_TARGET);
      expect(result.stdout).toContain('https://connect.shipstatic.com/');
    });

    it('a second deploy to the same domain repoints it — "updated", not "created"', async () => {
      const first = await runProgram(['--json', DEMO_SITE, '--domain', 'www.repointed.com']);
      const second = await runProgram([DEMO_SITE, '--domain', 'www.repointed.com']);
      expect(second.exitCode).toBe(0);
      expect(second.stdout).toContain('www.repointed.com domain updated');

      const after = await runProgram(['--json', 'domains', 'get', 'www.repointed.com']);
      const row = JSON.parse(after.stdout.trim());
      expect(row.links).toBe(2);
      expect(row.deployment).not.toBe(JSON.parse(first.stdout.trim()).deployment);
    });

    it('a failed link leaves the deployment reported and exits non-zero', async () => {
      // An apex domain: the platform hosts no apex (there is no CNAME to point
      // at it), so the upsert's creation guard refuses. The deploy SUCCEEDED
      // and is not rolled back — a deployed-but-unlinked site is a valid
      // platform state, and an idempotent re-run replays and links again.
      const before = mockState().deployments.length;
      const result = await runProgram([DEMO_SITE, '--domain', 'apex.com']);

      expect(result.exitCode).toBe(1);
      expect(mockState().deployments).toHaveLength(before + 1);
      // Beat one already ran, so the id the user paid for is on screen.
      expect(result.stdout).toContain('deployment uploaded');
      // The wire's own sentence, relayed.
      expect(result.stderr).toContain('apex domains are not allowed');
    });

    it('--json emits the error envelope when the link fails, and nothing else', async () => {
      const result = await runProgram(['--json', DEMO_SITE, '--domain', 'apex.com']);

      expect(result.exitCode).toBe(1);
      // One JSON exit: the deployment's beat is a text-channel sentence, so a
      // parser sees exactly one document and it is the failure.
      expect(result.stdout.trim()).toBe('');
      const envelope = JSON.parse(result.stderr.trim());
      expect(envelope.error).toBe(ErrorType.Validation);
      expect(envelope.status).toBe(400);
    });

    it('-q emits nothing when the link fails', async () => {
      const result = await runProgram(['-q', DEMO_SITE, '--domain', 'apex.com']);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.trim()).toBe('');
    });

    it('without the flag, -q still prints the deployment id — the pipe seed', async () => {
      // `ship ./dist -q | ship domains set <name>` is documented shell idiom
      // and stays. `--domain` is the one-intent spelling of the same two calls,
      // not its replacement, so the seed must be untouched forever.
      const result = await runProgram(['-q', DEMO_SITE]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toMatch(/^mock-deploy-\d{3}\.shipstatic\.com$/);
    });

    it('carries the deploy flags it shares the command with', async () => {
      const result = await runProgram([
        '--json',
        DEMO_SITE,
        '--domain',
        'www.labelled.com',
        '--label',
        'production',
      ]);
      expect(result.exitCode).toBe(0);
      // Labels are the DEPLOYMENT's; the answer is the domain, so read them
      // back off the deployment the domain now names.
      const linked = JSON.parse(result.stdout.trim()).deployment;
      const deployment = await runProgram(['--json', 'deployments', 'get', linked]);
      expect(JSON.parse(deployment.stdout.trim()).labels).toEqual(['production']);
    });
  });

  // ---------------------------------------------------------------------------
  // Deployments resource commands
  // ---------------------------------------------------------------------------

  describe('deployments', () => {
    it('list --json returns the seeded deployment', async () => {
      const result = await runProgram(['--json', 'deployments', 'list']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      // The list contract, verbatim through the CLI: the collection and its
      // cursor, nothing else.
      expect(Object.keys(output).sort()).toEqual(['cursor', 'deployments']);
      expect(output.deployments.map((d: { deployment: string }) => d.deployment)).toContain(SEEDED);
    });

    it('list paginates with --limit and --cursor through to the last page', async () => {
      // Two more deployments beside the seeded one: three rows, page size two.
      await runProgram(['--json', DEMO_SITE]);
      await runProgram(['--json', DEMO_SITE]);

      const first = await runProgram(['--json', 'deployments', 'list', '--limit', '2']);
      expect(first.exitCode).toBe(0);
      const page1 = JSON.parse(first.stdout.trim());
      expect(page1.deployments).toHaveLength(2);
      expect(page1.cursor).not.toBeNull();

      const second = await runProgram([
        '--json',
        'deployments',
        'list',
        '--limit',
        '2',
        '--cursor',
        page1.cursor,
      ]);
      const page2 = JSON.parse(second.stdout.trim());
      expect(page2.deployments).toHaveLength(1);
      expect(page2.cursor).toBeNull();

      const ids = [...page1.deployments, ...page2.deployments].map(
        (d: { deployment: string }) => d.deployment,
      );
      expect(new Set(ids).size).toBe(3);
    });

    it('text mode surfaces the continuation cursor as a rerun hint', async () => {
      await runProgram(['--json', DEMO_SITE]);
      const result = await runProgram(['deployments', 'list', '--limit', '1']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('more results available: rerun with --cursor');
    });

    it('text mode prints no hint on the last page', async () => {
      const result = await runProgram(['deployments', 'list']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('more results available');
    });

    it('list --limit rejects a non-number before any request', async () => {
      const result = await runProgram(['deployments', 'list', '--limit', 'many']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toLowerCase()).toContain('not a number');
    });

    it('get resolves a bare slug (API accepts slug or hostname)', async () => {
      const result = await runProgram(['deployments', 'get', SEEDED_SLUG]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(SEEDED);
    });

    it('get for a missing deployment exits 1 with not-found', async () => {
      const result = await runProgram(['deployments', 'get', 'absent-otter-zzz9999']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('not found');
    });

    it('set updates labels through PATCH and the server state changes', async () => {
      const result = await runProgram([
        'deployments',
        'set',
        SEEDED_SLUG,
        '--label',
        'alpha',
        '--label',
        'beta',
      ]);
      expect(result.exitCode).toBe(0);
      const row = mockState().deployments.find((d) => d.deployment === SEEDED);
      expect(row?.labels).toEqual(['alpha', 'beta']);
    });

    it('set with no --label clears all labels (empty array is the clear signal)', async () => {
      await runProgram(['deployments', 'set', SEEDED_SLUG, '--label', 'to-clear']);
      const result = await runProgram(['deployments', 'set', SEEDED_SLUG]);
      expect(result.exitCode).toBe(0);
      const row = mockState().deployments.find((d) => d.deployment === SEEDED);
      expect(row?.labels).toEqual([]);
    });

    it('delete reports the async 202 outcome as the state it acknowledged', async () => {
      // Addressed by BARE SLUG, acknowledged by HOSTNAME — the divergence this
      // assertion exists for. A deployment is addressable either way, so a
      // sentence built from the argument would name whichever form the caller
      // happened to type; the platform's identifier is the one that is true.
      const result = await runProgram(['deployments', 'delete', SEEDED_SLUG]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        `${SEEDED} deployment deleting: served until cleanup completes\n\n`,
      );
    });

    it('--json errors are machine-readable', async () => {
      // This assertion used to read `typeof parsed.error === 'string'` plus
      // `toContain('not found')` — both of which the INVERTED shape satisfied,
      // which is how prose under `error` survived here. Branch on the type, the
      // way the platform's own law says clients must; the envelope itself is
      // fenced across every producer in `json-errors.test.ts`.
      const result = await runProgram(['--json', 'deployments', 'get', 'absent-otter-zzz9999']);
      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stderr.trim());
      expect(parsed.error).toBe(ErrorType.NotFound);
      expect(parsed.status).toBe(404);
      expect(parsed.message).toContain('not found');
    });
  });

  // ---------------------------------------------------------------------------
  // Domains resource commands
  // ---------------------------------------------------------------------------

  describe('domains', () => {
    it('list --json returns the seeded platform domain', async () => {
      const result = await runProgram(['--json', 'domains', 'list']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.domains.map((d: { domain: string }) => d.domain)).toContain(
        'staging-site.shipstatic.com',
      );
    });

    it('get shows the seeded domain', async () => {
      const result = await runProgram(['domains', 'get', 'staging-site.shipstatic.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('staging-site.shipstatic.com');
    });

    it('get for an absent domain exits 1 with not-found', async () => {
      const result = await runProgram(['domains', 'get', 'www.absent-example.com']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('not found');
    });

    it('creating a custom domain enriches the output with DNS records and the setup link', async () => {
      const result = await runProgram(['domains', 'set', 'www.example.com', SEEDED_SLUG]);
      expect(result.exitCode).toBe(0);
      // A first (apex redirect), CNAME second (hosted endpoint).
      expect(result.stdout).toContain(A_RECORD_IP);
      expect(result.stdout).toContain(CNAME_TARGET);
      expect(result.stdout).toContain('https://connect.shipstatic.com/');
    });

    it('create --json strips the CLI-only enrichment fields', async () => {
      const result = await runProgram(['--json', 'domains', 'set', 'www.json-strip.com']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.domain).toBe('www.json-strip.com');
      expect(output._dnsRecords).toBeUndefined();
      expect(output._shareUrl).toBeUndefined();
      expect(output.isCreate).toBeUndefined();
    });

    it('updating an existing domain does not re-print DNS enrichment', async () => {
      const result = await runProgram([
        'domains',
        'set',
        'staging-site.shipstatic.com',
        '--label',
        'updated',
      ]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain(A_RECORD_IP);
    });

    it('quiet create prints exactly the domain name', async () => {
      const result = await runProgram(['-q', 'domains', 'set', 'www.quiet-create.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('www.quiet-create.com');
    });

    it('linking to a nonexistent deployment surfaces the 422 business error', async () => {
      const result = await runProgram([
        'domains',
        'set',
        'www.bad-link.com',
        'absent-otter-zzz9999',
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toLowerCase()).toContain('can only point at a deployment');
    });

    it('reservation (no deployment) creates an unverified custom domain', async () => {
      const result = await runProgram(['--json', 'domains', 'set', 'www.reserved-example.com']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.deployment).toBeNull();
      // DNS comes first in the precedence, so a reserved CUSTOM domain reads
      // `unverified` rather than `unlinked`: configuring DNS is the step in
      // front of choosing a deployment, and the standing names one step.
      expect(output.status).toBe('unverified');
      expect(output.verification).toBe('pending');
    });

    it('delete removes the row — a follow-up get is not-found', async () => {
      await runProgram(['domains', 'set', 'www.short-lived.com']);
      const deletion = await runProgram(['domains', 'delete', 'www.short-lived.com']);
      expect(deletion.exitCode).toBe(0);
      expect(deletion.stdout).toBe('www.short-lived.com domain deleted\n\n');
      const after = await runProgram(['domains', 'get', 'www.short-lived.com']);
      expect(after.exitCode).toBe(1);
    });
  });

  describe('domains sub-resources', () => {
    it('records lists the required DNS records (A first, CNAME second)', async () => {
      await runProgram(['domains', 'set', 'www.records-test.com']);
      const result = await runProgram(['--json', 'domains', 'records', 'www.records-test.com']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.apex).toBe('records-test.com');
      expect(output.records[0]).toEqual({ type: 'A', name: '@', value: A_RECORD_IP });
      expect(output.records[1]).toEqual({ type: 'CNAME', name: 'www', value: CNAME_TARGET });
    });

    it('records for a platform domain is refused — custom domains only', async () => {
      const result = await runProgram(['domains', 'records', 'staging-site.shipstatic.com']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('custom domains');
    });

    it('dns -q prints exactly the provider name', async () => {
      await runProgram(['domains', 'set', 'www.dns-test.com']);
      const result = await runProgram(['-q', 'domains', 'dns', 'www.dns-test.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('Cloudflare');
    });

    it('share prints the setup link', async () => {
      await runProgram(['domains', 'set', 'www.share-test.com']);
      const result = await runProgram(['domains', 'share', 'www.share-test.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('https://connect.shipstatic.com/');
    });

    it('verify queues once, then the cooldown answers a real 429', async () => {
      await runProgram(['domains', 'set', 'www.verify-test.com']);
      const first = await runProgram(['domains', 'verify', 'www.verify-test.com']);
      expect(first.exitCode).toBe(0);
      expect(first.stdout.toLowerCase()).toContain('queued');

      const second = await runProgram(['domains', 'verify', 'www.verify-test.com']);
      expect(second.exitCode).toBe(1);
      expect(second.stderr).toContain('already requested recently');
    });
  });

  describe('domains validate', () => {
    it('exits 0 for a valid domain', async () => {
      const result = await runProgram(['domains', 'validate', 'www.example.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('domain is valid');
    });

    it('normalizes a custom apex to www. (the auto-fix flow reads this)', async () => {
      const result = await runProgram(['-q', 'domains', 'validate', 'example.com']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('www.example.com');
    });

    /**
     * A pre-flight that cannot fail is not a gate. This exited 0 on an
     * unavailable name until 2026-09-17, so
     * `ship domains validate x && ship domains set x` walked straight past a
     * name already registered, and it printed the CLI's own words rather than
     * the platform's sentence.
     */
    it("exits 1 for a registered domain, in the platform's own words", async () => {
      const result = await runProgram(['domains', 'validate', 'staging-site.shipstatic.com']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('This domain is already in your account');
      expect(result.stdout).not.toContain('already taken');
    });

    it('exits 1 for an invalid domain', async () => {
      const result = await runProgram(['domains', 'validate', 'not a domain']);
      expect(result.exitCode).toBe(1);
    });

    it('quiet mode is silent for an invalid domain — the exit code is the answer', async () => {
      const result = await runProgram(['-q', 'domains', 'validate', 'not a domain']);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
    });

    it('--json reports valid: false with exit 1', async () => {
      const result = await runProgram(['--json', 'domains', 'validate', 'not a domain']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.trim()).valid).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Tokens resource commands
  // ---------------------------------------------------------------------------

  // A token's labels go through `validateLabels` here as on every other
  // resource; that check's refusals are tested where it lives, in
  // `@shipstatic/types`, and the mock does not reimplement the API's schema.
  describe('tokens', () => {
    it('create returns the secret once, shaped like a deploy token', async () => {
      const result = await runProgram(['--json', 'tokens', 'create']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.secret).toMatch(
        new RegExp(`^${DEPLOY_TOKEN.PREFIX}[0-9a-f]{${DEPLOY_TOKEN.HEX_LENGTH}}$`),
      );
      expect(output.labels).toEqual([]);
    });

    it('create --ttl --label: the server derives state from both options', async () => {
      const result = await runProgram([
        '--json',
        'tokens',
        'create',
        '--ttl',
        '3600',
        '--label',
        'temporary',
        '--label',
        'test',
      ]);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.labels).toEqual(['temporary', 'test']);

      // The options must have LEFT the process — assert the server-side row,
      // not the response echo.
      const state = mockState();
      const row = state.tokens.find((t) => t.token === output.token);
      expect(row?.labels).toEqual(['temporary', 'test']);
      expect(row?.expires).toBe(state.now + 3600);
    });

    it('create --ttl rejects a non-duration before any request (was NaN on the wire)', async () => {
      const result = await runProgram(['tokens', 'create', '--ttl', 'abc']);
      expect(result.exitCode).toBe(1);
      // `parseTtl`'s message names the grammar rather than the failure, since
      // a user who typed `abc` needs to know what to type instead.
      expect(result.stderr.toLowerCase()).toContain('duration');
      expect(mockState().tokens).toHaveLength(0);
    });

    it('create --ttl speaks the same grammar as the deploy — one word everywhere', async () => {
      // The flag took bare integers only until 2026-08-12. It was the
      // platform's only ttl then, so there was nothing to be consistent with;
      // the moment the deploy learned the same word, two spellings of one
      // duration would have been two grammars to remember.
      const result = await runProgram(['tokens', 'create', '--ttl', '1h', '--json']);
      expect(result.exitCode).toBe(0);
      const [created] = mockState().tokens;
      // Observed the way a caller observes it — through `expires`, since the
      // duration is a request and the instant is the answer.
      expect(created?.expires).toBe((created?.created ?? 0) + 3600);
    });

    it('create --ttl reaches the wire even though the PROGRAM declares the flag', async () => {
      // The trap this pairing exists for: `--ttl` is declared on the deploy
      // shortcut, which IS the program, so Commander's root consumes it and it
      // never reaches this command's own `cmdOptions`. Reading it there — as
      // this command correctly did while it owned the flag alone — silently
      // minted a permanent token for every `--ttl` the user typed.
      const result = await runProgram(['tokens', 'create', '--ttl', '3600']);
      expect(result.exitCode).toBe(0);
      const [created] = mockState().tokens;
      expect(created?.expires).toBe((created?.created ?? 0) + 3600);
    });

    it('create -q prints exactly the secret (the value you pipe forward)', async () => {
      const result = await runProgram(['-q', 'tokens', 'create']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toMatch(
        new RegExp(`^${DEPLOY_TOKEN.PREFIX}[0-9a-f]{${DEPLOY_TOKEN.HEX_LENGTH}}$`),
      );
    });

    it('get resolves one token — the same row the listing shows', async () => {
      // Deployments and domains have had `get` since they existed; a token
      // is no less a resource for being small. The two surfaces are compared
      // to each other rather than to a literal, because the item-read exists
      // to be addressable, not to say more.
      const created = await runProgram(['--json', 'tokens', 'create']);
      const id = JSON.parse(created.stdout.trim()).token;

      // Sequential: the in-process tier shares one stdout capture, so two
      // concurrent programs interleave into an unparsable stream.
      const item = await runProgram(['--json', 'tokens', 'get', id]);
      const list = await runProgram(['--json', 'tokens', 'list']);

      expect(item.exitCode).toBe(0);
      const row = JSON.parse(item.stdout.trim());
      const listed = JSON.parse(list.stdout.trim()).tokens.find(
        (t: { token: string }) => t.token === id,
      );
      expect(row).toEqual(listed);
      // The secret is shown once at creation and never again.
      expect(row.secret).toBeUndefined();
    });

    it('list shows created tokens', async () => {
      const created = await runProgram(['--json', 'tokens', 'create']);
      const id = JSON.parse(created.stdout.trim()).token;
      const result = await runProgram(['--json', 'tokens', 'list']);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.tokens.map((t: { token: string }) => t.token)).toContain(id);
    });

    it('delete revokes the token — 200 with the acknowledgement, and the row is gone', async () => {
      const created = await runProgram(['--json', 'tokens', 'create']);
      const id = JSON.parse(created.stdout.trim()).token;
      const deletion = await runProgram(['tokens', 'delete', id]);
      expect(deletion.exitCode).toBe(0);
      expect(deletion.stdout).toBe(`${id} deploy token deleted\n\n`);
      expect(mockState().tokens.find((t) => t.token === id)).toBeUndefined();
    });

    it('delete for an unknown token exits 1 with not-found', async () => {
      const result = await runProgram(['tokens', 'delete', 'absent1']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('not found');
    });
  });

  // ---------------------------------------------------------------------------
  // Completion — a local command, and the exit code that proves it
  // ---------------------------------------------------------------------------

  describe('completion', () => {
    /** A throwaway HOME so no assertion can touch the developer's dotfiles. */
    const sandbox = () => ({ HOME: mkdtempSync(path.join(tmpdir(), 'ship-comp-')) });

    it('exits 1 when the shell is unsupported', async () => {
      // The whole point of routing these through `handleError`. Until
      // 2026-07-29 completion reported `[error] …` and then exited 0, so
      // `ship completion install && …` ran the second command after a failure.
      const result = await runProgram(['completion', 'install'], {
        env: { ...sandbox(), SHELL: '/bin/csh' },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('unsupported shell: /bin/csh');
    });

    it('exits 1 with the wire envelope in --json, and no fabricated status', async () => {
      const result = await runProgram(['completion', 'install', '--json'], {
        env: { ...sandbox(), SHELL: '/bin/csh' },
      });

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stderr.trim());
      expect(parsed.error).toBe(ErrorType.Config);
      // A local failure made no request. A `status` here would be a plausible
      // lie — which is why the type is one of the statusless client-only ones.
      expect(parsed).not.toHaveProperty('status');
    });

    it('exits 1 when there is nothing to uninstall', async () => {
      const result = await runProgram(['completion', 'uninstall'], {
        env: { ...sandbox(), SHELL: '/bin/zsh' },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('profile file not found');
    });

    // The SUCCESS path needs `completions/` beside the entry, which is a fact
    // of the built layout — `dist/cli.cjs` has it, `src/node/cli/` does not.
    // It is proven in the smoke tier, against the real binary.
  });
});
