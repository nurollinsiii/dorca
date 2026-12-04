import { atom, Button, Collapsible, Input, plugin, read, Row, secrets, Select, set, Stack, Text } from 'orca'
import type { ModelOption } from './harnesses'
import { OPENROUTER_SECRET } from './protocol'
import type { OpenRouterUsage } from './openrouter'

const draft = atom('')
const pending = atom(false)
const configured = atom(false)
const usage = atom<OpenRouterUsage | null>(null)
const notice = atom('')
const expanded = atom(false)
const catalog = atom<ModelOption[]>([])
const loadingModels = atom(false)
const catalogNotice = atom('')

async function browseModels() {
  if (read(loadingModels)) return
  set(loadingModels, true)
  set(catalogNotice, '')
  try {
    const { models } = await plugin.request('relay.discoverModels', { harness: 'openrouter' })
    set(catalog, models)
    if (!models.length) set(catalogNotice, 'No models listed. Check the saved key or enter a model ID.')
  } catch {
    set(catalogNotice, 'Model catalog unavailable. You can still enter a model ID.')
  } finally {
    set(loadingModels, false)
  }
}

async function updateKey(action: 'save' | 'remove' | 'refresh') {
  if (read(pending)) return
  set(pending, true)
  set(notice, '')
  if (action !== 'refresh') {
    set(catalog, [])
    set(catalogNotice, '')
  }
  set(usage, null)
  try {
    if (action === 'save') {
      await secrets.set(OPENROUTER_SECRET, read(draft).trim())
      set(draft, '')
      set(configured, true)
    } else if (action === 'remove') {
      await secrets.delete(OPENROUTER_SECRET)
      set(draft, '')
      set(configured, false)
      return
    }
    const status = await plugin.request('relay.openRouterUsage')
    set(configured, status.configured)
    set(usage, status.usage)
    set(notice, status.error ?? '')
  } catch {
    const saved = action === 'save' && !read(draft)
    set(notice, action === 'refresh' || saved
      ? 'Could not load OpenRouter key usage.'
      : 'Could not update the key. Check Orca’s encrypted secret storage.')
  } finally {
    set(pending, false)
  }
}

export function OpenRouterAccount({ busy }: { busy: boolean }) {
  const saved = read(configured)
  const spending = read(usage)
  const disabled = read(pending) || read(loadingModels) || busy
  const dollars = (n: number) => '$' + n.toFixed(2)
  return (
    <Collapsible title="OpenRouter key and usage" open={read(expanded)} onChange={(open) => {
      set(expanded, open)
      if (open) void updateKey('refresh')
      else set(draft, '')
    }}>
      <Stack gap="xs">
        <Input label={saved ? 'Replace OpenRouter API key' : 'OpenRouter API key'} type="password"
          value={read(draft)} onChange={(value) => set(draft, value)} disabled={disabled} />
        <Row gap="xs" wrap>
          <Button size="xs" disabled={disabled || !read(draft).trim()} onPress={() => void updateKey('save')}>Save key</Button>
          {saved ? <Button size="xs" disabled={disabled} onPress={() => void updateKey('remove')}>Remove key</Button> : null}
          {saved ? <Button size="xs" disabled={disabled} onPress={() => void updateKey('refresh')}>Refresh usage</Button> : null}
        </Row>
        {spending?.monthly != null ? (
          <Text size="sm">{spending.monthlyLimit === null
            ? `${dollars(spending.monthly)} spent this month`
            : `${dollars(spending.monthly)} of ${dollars(spending.monthlyLimit)} spent this month`}</Text>
        ) : null}
        {spending?.total != null ? <Text size="xs">{`All-time key spending: ${dollars(spending.total)}`}</Text> : null}
        {read(notice) ? <Text size="xs" tone="warning">{read(notice)}</Text> : null}
      </Stack>
    </Collapsible>
  )
}

const modelDrafts = {
  implementer: atom({ target: '', value: '' }),
  reviewer: atom({ target: '', value: '' })
}

export function OpenRouterModelInput(props: {
  role: 'implementer' | 'reviewer'
  contractPath: string
  model: string
  disabled: boolean
  save: (value: string) => void
}) {
  const field = modelDrafts[props.role]
  const target = props.contractPath + ':' + props.model
  const current = read(field)
  const value = current.target === target ? current.value : props.model
  const label = props.role === 'implementer' ? 'Implementer' : 'Reviewer'
  const models = read(catalog)
  const filter = value === props.model ? '' : value.trim().toLowerCase()
  const options = models.filter(m => (m.id + ' ' + m.label).toLowerCase().includes(filter)).slice(0, 100)
  const save = (id: string) => {
    set(field, { target: '', value: '' })
    props.save(id.trim())
  }
  return (
    <Stack gap="xs">
      <Row gap="xs" align="end">
        <Input label={label + ' OpenRouter model ID'} placeholder="Search or enter provider/model-id" value={value}
          disabled={props.disabled} onChange={(value) => set(field, { target, value })}
          onSubmit={(value) => save(value)} />
        <Button size="xs" disabled={props.disabled || !value.trim() || value.trim() === props.model}
          onPress={() => save(value)}>Save model</Button>
      </Row>
      <Row gap="xs" align="end">
        {models.length ? <Select label={label + ' matching models'} value="" placeholder="Choose a model"
          disabled={props.disabled} options={options.map(m => ({ value: m.id, label: m.id }))}
          onChange={save} /> : null}
        <Button size="xs" disabled={props.disabled || read(loadingModels) || read(pending)} onPress={() => void browseModels()}>
          {models.length ? 'Refresh models' : 'Browse models'}
        </Button>
      </Row>
      {read(catalogNotice) ? <Text size="xs">{read(catalogNotice)}</Text> : null}
    </Stack>
  )
}
