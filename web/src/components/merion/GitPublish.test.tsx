// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { GitPublishCard, GitPublishPreview } from './GitPublish'
import type { GitPublication, PublishableChangesets } from '../../api/agents'

vi.mock('../../contexts/ToastContext', () => ({ useToastContext: () => ({}) }))

const data: PublishableChangesets = {
  blocked: null,
  remotes: [{ name: 'app', base: 'main', repo: 'acme/app' }],
  changesets: [{ changeset_id: 'c1', command: 'make fix', publications: [] }],
}
const publication: GitPublication = {
  approval_id: 'a1', remote: 'app', branch: 'sentra/x', status: 'approved', published: false,
  apply_error: null, pull_request_url: null,
}
const card = (d: PublishableChangesets) =>
  renderToStaticMarkup(<GitPublishCard sessionId="s1" data={d} onChanged={() => {}} />)
const withPublication = (p: Partial<GitPublication>) =>
  card({ ...data, changesets: [{ ...data.changesets[0], publications: [{ ...publication, ...p }] }] })

describe('GitPublishCard', () => {
  it('offers to publish an applied changeset', () => {
    expect(card(data)).toContain('Publish…')
    expect(card(data)).toContain('acme/app, draft pull request into main')
  })

  it('offers a retry, not a second publication, for a failed one', () => {
    const html = withPublication({ apply_error: 'the Git host answered 500' })
    expect(html).toContain('Retry publish')
    expect(html).not.toContain('Publish…')
  })

  it('links only an http(s) pull request address', () => {
    expect(withPublication({ published: true, pull_request_url: 'https://example.test/pr/1' })).toContain('href="https://example.test/pr/1"')
    expect(withPublication({ published: true, pull_request_url: 'javascript:alert(1)' })).not.toContain('href=')
  })

  it('offers nothing new for an ended session, and nothing at all without a remote', () => {
    expect(card({ ...data, blocked: 'the session has ended' })).not.toContain('Publish…')
    expect(card({ ...data, remotes: [] })).toBe('')
  })
})

describe('GitPublishPreview', () => {
  it('shows the diff, and says so when there is none', () => {
    expect(renderToStaticMarkup(<GitPublishPreview preview={{ fields: [{ label: 'Diff', value: '+two' }] }} />)).toContain('+two')
    expect(renderToStaticMarkup(<GitPublishPreview preview={null} />)).toContain('nothing to review')
  })

  it('wraps the text of a review, and keeps a diff unwrapped', () => {
    const preview = { fields: [{ label: 'Summary', value: 'Looks close.' }] }
    expect(renderToStaticMarkup(<GitPublishPreview preview={preview} wrap />)).toContain('whitespace-pre-wrap')
    expect(renderToStaticMarkup(<GitPublishPreview preview={preview} />)).not.toContain('whitespace-pre-wrap')
    expect(renderToStaticMarkup(<GitPublishPreview preview={null} wrap />)).toContain('The review text is not available')
  })
})
