'use client'

// The browser tab's title: the page, then the project. Next.js writes the site's title when it changes page, sometimes
// after this has run, so the title is put back whenever something else changes it.

import { useEffect } from 'react'

export const pageTitle = (parts: (string | null | undefined)[]) => [...parts.filter(Boolean), 'RunF9'].join(' · ')

// The layout names every page; a page that knows more (a plan's own name) wins over it while it is open.
let layoutTitle = '', ownTitle = ''
const apply = () => { const t = ownTitle || layoutTitle; if (t && document.title !== t) document.title = t }

/** Called once, by the dashboard layout. */
export function useLayoutTitle(parts: (string | null | undefined)[]) {
  const title = pageTitle(parts)
  useEffect(() => { layoutTitle = title; apply() }, [title])
  useEffect(() => {
    const mo = new MutationObserver(apply)
    mo.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => { mo.disconnect(); layoutTitle = '' }
  }, [])
}

/** A page's own title; null leaves the layout's. */
export function usePageTitle(parts: (string | null | undefined)[] | null) {
  const title = parts ? pageTitle(parts) : ''
  useEffect(() => { ownTitle = title; apply(); return () => { ownTitle = ''; apply() } }, [title])
}
