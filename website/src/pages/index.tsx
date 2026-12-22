// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type {ReactNode} from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import {PageMetadata} from '@docusaurus/theme-common';
import Reveal from '@site/src/components/Reveal';
import Quickstart from '@site/src/components/compare/Quickstart';
import type {Quick} from '@site/src/components/compare/data';
import {CtaBand, HeroShell, HonestyBand, Page, Section, useHashScroll} from '@site/src/components/marketing/Shell';
import shell from '@site/src/components/marketing/Shell.module.css';
import styles from './home.module.css';

/** The four front doors: one API behind all of them. */
const DOORS: [string, string][] = [
  ['CLI', '`sentractl` creates, inspects and scripts everything the API can do.'],
  ['Web console', '92 pages: fleet health, VMs, networks, storage, security and Merion.'],
  ['Kubernetes operator', '`VirtualMachine` resources next to your pods, turned into API calls.'],
  ['Terraform', 'A provider is included. Plan your private cloud like any other.'],
];

const PILLARS: [string, string, string, string][] = [
  ['Compute and network', 'VM lifecycle and software-defined networking, with a TC/eBPF dataplane that enforces per-VM policy and rate limits.', '/docs/network-fabric-architecture', 'Network Fabric'],
  ['Secure by default', 'PAM, LDAP and OIDC sign-in, JWT auth, three-tier RBAC, audit export and encryption at rest. Built in, not bolted on.', 'https://github.com/zyvorai/sentra/blob/main/SECURITY.md', 'Security'],
  ['Private inference (Beta)', 'OpenAI-compatible endpoints on the same daemon: models, Maglev-weighted backends and API keys. Single-cluster Beta, not GA.', '/docs/ai-workloads-at-a-glance', 'AI Workloads'],
];

const MERION: [string, string][] = [
  ['Approve from anywhere', 'Your iPhone or Android phone signs each decision with a key that never leaves it. Slack and Teams get the same request with the host-rendered preview; buttons appear only when no phone signature is required.'],
  ['See everything it did', 'Every action lands in a signed audit trail. Send it to any OpenTelemetry collector; an allowlist keeps file contents, previews and credentials out.'],
  ['Propose, then decide', 'The agent speculates in an isolated copy of the cell. Its changes wait behind an approval, and the agent can never approve.'],
  ['Sealed by design', 'A deny-all network policy set by the host, credentials that never enter the cell, and a counter that shows zero outbound connections.'],
];

const QUICK: Quick[] = [
  {
    id: 'source',
    label: 'From source',
    blurb: 'Build, install, start the daemon, and create your first VM. Needs a Linux server with KVM.',
    code: `# Ubuntu / Debian: Node.js 22 first, if \`node -v\` is older
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs

git clone https://github.com/zyvorai/sentra.git && cd sentra
sudo ./setup.sh        # installs packages and Rust, builds, installs and starts sentrad

# First sign-in: user admin, password from this file
sudo cat /var/lib/sentrad/.admin_password

# The CLI needs a token
export SENTRA_TOKEN=$(curl -sk -X POST https://localhost:9095/api/auth/login \\
  -H 'Content-Type: application/json' \\
  -d "{\\"username\\":\\"admin\\",\\"password\\":\\"$(sudo cat /var/lib/sentrad/.admin_password)\\"}" | jq -r .token)

sentractl create web-01 --image fedora-41 --cpus 2 --memory 4096 --tenant acme`,
    expect: 'Console at https://localhost:9095/app (self-signed certificate). The daemon listens on 127.0.0.1 only: use an SSH tunnel to reach it from another machine.',
    needs: [
      'Linux server with KVM and systemd (Fedora, RHEL, Rocky, AlmaLinux, CentOS, Ubuntu or Debian)',
      'Node.js 22 or later (setup.sh does not upgrade it; Ubuntu 24.04 ships 18)',
      'FluxVM on this host (port 7788) to create real VMs; the daemon runs without it',
      'Ports 9095 (API and UI) and 7788 (FluxVM, localhost)',
    ],
    href: '/docs/getting-started/Quick-Start',
    cta: 'Getting started',
  },
  {
    id: 'ship',
    label: 'Ship to a host',
    blurb: 'One command puts FluxVM and Sentra on a remote bare-metal host.',
    code: './scripts/ship USER@HOST',
    expect: 'Sentra and FluxVM running under systemd',
    needs: ['SSH access to the host', 'Linux with KVM'],
    href: '/docs/deploy',
    cta: 'Deploy guide',
  },
  {
    id: 'docker',
    label: 'Docker',
    blurb: 'Try it in containers on a machine that has KVM.',
    code: 'make docker-up',
    expect: 'http://localhost:9095',
    needs: ['Docker or Podman', '/dev/kvm available'],
    href: '/docs/DOCKER',
    cta: 'Docker guide',
  },
];

/** Console screenshot in both themes; CSS shows the one that matches. */
function Shot({name, alt, hero}: {name: string; alt: string; hero?: boolean}): ReactNode {
  // join by hand: useBaseUrl('/sentra/…') would take the asset folder for the site's baseUrl
  const dir = `${useBaseUrl('/')}sentra/${name}`;
  const light = `${dir}-light.png`;
  const dark = `${dir}-dark.png`;
  return (
    <span className={hero ? `${styles.shot} ${styles.heroShot}` : styles.shot}>
      {[light, dark].map((src, i) => (
        <img
          key={src}
          className={i ? styles.onlyDark : styles.onlyLight}
          src={src}
          alt={alt}
          width={1440}
          height={900}
          loading={hero ? undefined : 'lazy'}
        />
      ))}
    </span>
  );
}

/** Two-up product tiles: [title, line, link, link label, screenshot]. */
const TILES: [string, string, string, string, string][] = [
  ['Launch', 'Give an agent a repository and a task.', '/docs/getting-started/Quick-Start', 'Get started', 'launch'],
  ['Runs', 'Every run, and each step on a timeline.', '/start', 'Read the docs', 'runs'],
  ['Evals', 'Check the work before you trust it.', '/start', 'Read the docs', 'evals'],
  ['Usage', 'Know what your agents spend.', '/start', 'Read the docs', 'usage'],
];

export default function Home(): ReactNode {
  useHashScroll();
  return (
    <Layout
      title="Sentra — run AI agents on your own infrastructure"
      description="Launch coding agents in sealed sandboxes on your own Linux servers, watch every step, and apply only the changes you approve. Source-available, Zyvor Production Licence v2.0.">
      <PageMetadata image="/img/social-card.png" />
      <Page>
        <HeroShell
          eyebrow="Sentra"
          title="Agents propose."
          accent="You approve."
          sub="Run coding agents in sealed sandboxes on your own servers. Every step is recorded, and nothing is applied until you say so."
          buttons={
            <>
              <a className="button button--primary button--lg" href="#start">
                Get started
              </a>
              <Link className="button button--outline button--lg button--secondary" to="/merion">
                Meet Merion
              </Link>
            </>
          }
          media={<Shot name="approvals" alt="Sentra console: an agent waiting for approval, with Deny and Approve buttons" hero />}
          stats={[
            ['1', 'microVM per session'],
            ['3', 'coding runtimes'],
            ['0', 'secrets in the sandbox'],
          ]}
        />
        <main>
          <ul className={styles.grid}>
            {TILES.map(([title, line, to, cta, shot]) => (
              <li key={title} className={styles.product}>
                <Heading as="h2">{title}</Heading>
                <p>{line}</p>
                <Link className="button button--primary" to={to} aria-label={`${cta}: ${title}`}>
                  {cta}
                </Link>
                <Shot name={shot} alt={`Sentra console: the ${title} page`} />
              </li>
            ))}
          </ul>

          <Section
            id="doors"
            eyebrow="Underneath"
            title="One daemon. Four front doors."
            lede="The CLI, the console, Kubernetes and Terraform all talk to the same API, so nothing drifts between them."
            wide>
            <ul className={styles.four}>
              {DOORS.map(([t, b], i) => (
                <li key={t}>
                  <Reveal delay={i * 80} className={shell.tile}>
                    <b>{t}</b>
                    <span>{b}</span>
                  </Reveal>
                </li>
              ))}
            </ul>
            <p className={styles.note}>
              Sentra decides what should exist. <a href="https://github.com/zyvorai/zyvor-fluxvm">FluxVM</a> makes it
              exist. <a href="https://github.com/zyvorai/zyvor-guestkit">GuestKit</a> prepares the disk.
            </p>
          </Section>

          <Section id="pillars" eyebrow="What is inside" title="Everything a private cloud needs." tint wide>
            <ul className={shell.cards}>
              {PILLARS.map(([t, b, to, cta], i) => (
                <li key={t}>
                  <Reveal delay={i * 100} className={shell.fill}>
                    <div className={shell.card}>
                      <Heading as="h3">{t}</Heading>
                      <p className={styles.body}>{b}</p>
                      <Link className={shell.cardLink} to={to}>
                        {cta} ›
                      </Link>
                    </div>
                  </Reveal>
                </li>
              ))}
            </ul>
          </Section>

          <Section
            id="merion"
            eyebrow="Merion"
            title="Your agent gets a real computer. You keep the keys."
            lede="An open workstation for an AI agent you can’t fully trust: a sealed microVM, network rules the host enforces, and approvals only you can give."
            wide>
            <ul className={styles.four}>
              {MERION.map(([t, b], i) => (
                <li key={t}>
                  <Reveal delay={i * 80} className={shell.tile}>
                    <b>{t}</b>
                    <span>{b}</span>
                  </Reveal>
                </li>
              ))}
            </ul>
            <Link className={styles.more} to="/merion">
              Explore Merion ›
            </Link>
          </Section>

          <Section
            id="clusters"
            eyebrow="Fleets"
            title="Every cluster. One view."
            lede="Register your other Sentra daemons and see their hosts, VMs and health together. A host that is down never breaks the list, and maintenance runs on the target host’s own API with your own permissions."
            tint>
            <Link className={styles.more} to="/docs/federation">
              Federation guide ›
            </Link>
          </Section>

          <Section id="start" eyebrow="Get started" title="Five minutes. One server.">
            <Quickstart items={QUICK} />
          </Section>

          <HonestyBand
            items={[
              <>
                Live migration: the disk-copy path is GA; the native FluxVM transport is preview and full HA cutover is
                pre-GA.
              </>,
              <>AI Workloads is single-cluster Beta, not GA.</>,
              <>
                Merion evidence is <code>software-test</code>. The Slack, Teams, OpenTelemetry, federation and Android
                features are tested against local fakes, not yet a live workspace, collector, second daemon or device.
              </>,
            ]}
          />

          <CtaBand title="Run it yourself.">
            <Link className="button button--primary button--lg" to="/docs/getting-started/Quick-Start">
              Quick start
            </Link>
            <Link className="button button--outline button--lg button--secondary" to="/start">
              Docs
            </Link>
          </CtaBand>
        </main>
      </Page>
    </Layout>
  );
}
