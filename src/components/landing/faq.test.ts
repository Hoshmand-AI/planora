import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Faq } from './Sections'

describe('the landing page says how to join in one way', () => {
  it('by invitation where sign-up is closed', () => {
    const html = renderToStaticMarkup(createElement(Faq, { inviteOnly: true }))
    expect(html).toContain('firms join by invitation')
    expect(html).not.toContain('Get started')
  })
  it('from Get started where sign-up is open', () => {
    const html = renderToStaticMarkup(createElement(Faq, { inviteOnly: false }))
    expect(html).toContain('Create your organization from Get started; it is free for up to 3 uploaded schedules.')
    expect(html).not.toMatch(/private beta|by invitation/i)
  })
})
