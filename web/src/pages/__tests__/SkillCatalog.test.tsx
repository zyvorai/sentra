// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import SkillCatalog, { VersionList } from '../agents/SkillCatalog'
import type { SkillGate, SkillRecord } from '../../api/agents'

const record = (version: string): SkillRecord => ({ name: 'notes', version, digest_sha256: version, files: [], created_at: '' })
const held: SkillGate = { id: 'g', skill: 'notes', version: 'bbb', state: 'held', reason: 'bot: pass rate drops', started_at: '', agents: [] }

describe('VersionList', () => {
  const props = { versions: [record('aaa'), record('bbb')], current: 'aaa', gates: [held] }
  it('says why a version is held and lets only an admin override it', () => {
    const html = renderToStaticMarkup(<VersionList {...props} onPromote={() => {}} />)
    expect(html).toContain('Held back')
    expect(html).toContain('pass rate drops')
    expect(html).toContain('Make bbb current')
    expect(html).not.toContain('Make aaa current')
    expect(renderToStaticMarkup(<VersionList {...props} />)).not.toContain('Make bbb current')
  })
})

describe('SkillCatalog', () => {
  const show = (skills: SkillRecord[]) =>
    renderToStaticMarkup(<SkillCatalog skills={skills} loaded isAdmin={false} refresh={async () => {}} />)
  it('lists skills with a search box, or says there are none', () => {
    expect(show([record('aaa')])).toContain('Search skills')
    expect(show([])).toContain('No skills are published.')
  })
})
