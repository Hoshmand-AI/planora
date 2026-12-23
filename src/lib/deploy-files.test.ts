import fs from 'node:fs'
import { describe, expect, it } from 'vitest'

// The private-install files name things the app needs; nothing else in the tests reads them.
const read = (file: string) => fs.readFileSync(file, 'utf8')

describe('private install files', () => {
  it('the image carries public/, which the standalone server leaves out', () => {
    const runtime = read('Dockerfile').split(/^FROM /m).find(s => /AS runtime\b/.test(s.split('\n')[0]))!
    expect(runtime).toMatch(/^COPY --from=build \/app\/public \.\/public$/m)
  })

  it('Compose passes on every setting that .env.onprem.example offers', () => {
    const compose = read('docker-compose.yml')
    const offered = [...read('.env.onprem.example').matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1])
    expect(offered).toEqual(expect.arrayContaining(['RUNF9_EMBEDDINGS_MODEL', 'RUNF9_ALERT_WEBHOOK_URL', 'RESEND_API_KEY', 'RUNF9_TRUSTED_PROXY_HOPS']))
    expect(offered.filter(n => !compose.includes(`\${${n}:`))).toEqual([])
  })

  it('the AWS template counts its load balancer, so a visitor cannot choose the address that is recorded', () => {
    expect(read('public/deploy/aws/runf9.yaml')).toContain("{ Name: RUNF9_TRUSTED_PROXY_HOPS, Value: '1' }")
  })
})
