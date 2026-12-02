import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { parseChat } from './parseChat'

const two = (value: number) => String(value).padStart(2, '0')
const chat = (format: (i: number, sender: string, text: string) => string, { senders = ['Ada', 'Bola'], count = 40, text = (() => 'see you tomorrow') as (i: number) => string } = {}) =>
  Array.from({ length: count }, (_, i) => format(i, senders[i % senders.length], text(i))).join('\n')
const android = (i: number, sender: string, text: string) => `${two(1 + Math.floor(i / 10))}/03/2025, 10:${two(i % 60)} - ${sender}: ${text}`
const file = (content: string | Uint8Array, name = 'chat.txt') => new File([content as BlobPart], name)
const parse = async (content: string | Uint8Array, name?: string, includeAiChunks = false) => (await parseChat(file(content, name), { includeAiChunks })).result
const total = <K extends 'mediaCount' | 'voiceNotes' | 'laughs' | 'nightMessages'>(result: Awaited<ReturnType<typeof parse>>, key: K) => result.members.reduce((sum, member) => sum + (member[key] ?? 0), 0)

describe('export formats', () => {
  it.each([
    ['dots', (i: number, s: string, t: string) => `05.03.25, 10:${two(i)} - ${s}: ${t}`],
    ['dashes', (i: number, s: string, t: string) => `05-03-2025 10:${two(i)} - ${s}: ${t}`],
    ['year first', (i: number, s: string, t: string) => `2025-03-05, 10:${two(i)} - ${s}: ${t}`],
    ['iOS dots', (i: number, s: string, t: string) => `[05.03.25, 10:${two(i)}:00] ${s}: ${t}`]
  ])('reads %s dates', async (_name, format) => {
    expect((await parse(chat(format))).range.start).toBe('5 Mar 2025')
  })

  it('reads ambiguous US dates as month first when that keeps the export in order', async () => {
    const result = await parse(chat((i, s, t) => `[3/${1 + Math.floor(i / 4)}/25, 9:${two(i)}:00 PM] ${s}: ${t}`))
    expect(result.range).toEqual({ start: '1 Mar 2025', end: '10 Mar 2025' })
  })

  it('applies a.m. and p.m.', async () => {
    expect(total(await parse(chat((i, s, t) => `05/03/2025, 12:${two(i)} a.m. - ${s}: ${t}`)), 'nightMessages')).toBe(40)
    expect(total(await parse(chat((i, s, t) => `05/03/2025, 2:${two(i)} p.m. - ${s}: ${t}`)), 'nightMessages')).toBe(0)
  })

  it('skips impossible dates instead of rolling them over', async () => {
    await expect(parse(chat((i, s, t) => `31/02/2025, 10:${two(i)} - ${s}: ${t}`))).rejects.toThrow('P-102')
  })

  it('keeps the local calendar day just after midnight', async () => {
    const result = await parse(chat((i, s, t) => `05/03/2025, 00:${two(i)} - ${s}: ${t}`))
    expect(result.totals.busiestDay.date).toBe('2025-03-05')
  })

  it('keeps members whose names contain system words', async () => {
    const result = await parse(chat(android, { senders: ['Joe Leftwich', 'Addedayo'] }))
    expect(result.members.map((member) => member.name)).toEqual(['Joe Leftwich', 'Addedayo'])
  })

  it('does not glue system lines onto the message above', async () => {
    const result = await parse(`${chat(android)}\n09/03/2025, 23:00 - Ada left\n09/03/2025, 23:01 - Ada changed the subject to "Trip: Lagos"\n[09/03/2025, 23:02] Trip: ‎Ada added Chidi`)
    expect(result.totals.words).toBe(120)
    expect(result.members).toHaveLength(2)
  })

  it('drops iOS group events but keeps typed messages that use the same words', async () => {
    const typed = chat((i, s, t) => `[05/03/2025, 10:${two(i)}:00] ${s}: ${t}`, { text: () => 'I left and added it: \u200eremoved' })
    const result = await parse(`${typed}\n[05/03/2025, 11:00:00] Chidi: \u200eAda added Chidi\n[05/03/2025, 11:01:00] Dayo: \u200eDayo pinned a message`)
    expect(result.totals.messages).toBe(40)
    expect(result.members).toHaveLength(2)
  })

  it('counts attached files as media and keeps their file names out of vocabulary', async () => {
    const bodies = ['IMG-20250301-WA0001.jpg (file attached)\nholiday', 'PTT-20250301-WA0002.opus (file attached)', '<attached: 00001-PHOTO.jpg>', '‎audio omitted', '<Media omitted>']
    const result = await parse(chat(android, { text: (i) => bodies[i % 5] }))
    expect(total(result, 'mediaCount')).toBe(40)
    expect(total(result, 'voiceNotes')).toBe(16)
    expect(result.topWords?.map((item) => item.word)).toEqual(['holiday'])
  })

  it('counts laughs without counting ordinary words', async () => {
    expect(total(await parse(chat(android, { text: () => 'the sheet is heeled, haa' })), 'laughs')).toBe(0)
    expect(total(await parse(chat(android, { text: () => 'LMFAO hahaha kikiki' })), 'laughs')).toBe(40)
  })

  it('picks the chat out of a zip that also holds another text file', async () => {
    const zip = zipSync({ 'notes.txt': strToU8('shopping list\nrice'), 'WhatsApp Chat with Ada.txt': strToU8(chat(android)) })
    expect((await parse(zip, 'export.zip')).totals.messages).toBe(40)
  })

  it('reads the chat from a zip that stopped downloading partway', async () => {
    const media = new Uint8Array(200_000).map((_, index) => (index * 7919) % 251)
    const zip = zipSync({ 'WhatsApp Chat with Ada.txt': strToU8(chat(android)), 'IMG-0001.jpg': [media, { level: 0 }] })
    expect((await parse(zip.slice(0, zip.length - 120_000), 'export.zip')).totals.messages).toBe(40)
    await expect(parse(zipSync({ 'IMG-0001.jpg': [media, { level: 0 }] }).slice(0, 50_000), 'export.zip')).rejects.toThrow('P-105')
  })

  it('reads UTF-16 files', async () => {
    expect((await parse(new Uint8Array(Buffer.from(`﻿${chat(android)}`, 'utf16le')))).totals.messages).toBe(40)
  })

  it('redacts first names, short names and possessives before AI upload', async () => {
    const result = await parse(chat(android, { senders: ['Adaeze Obi', 'Bo', 'Chidi'], text: () => 'tell Adaeze and Bo about Obi’s book, it is boring' }), undefined, true)
    const sent = result.aiChunks!.map((chunk) => chunk.text).join('\n')
    expect(sent).not.toMatch(/\b(Adaeze|Obi|Bo|Chidi)\b/)
    expect(sent).toContain('book, it is boring')
    expect(sent).toContain('Person A')
  })
})

describe('very large chats', () => {
  it('samples AI input across the whole period but counts every message', async () => {
    const result = await parse(chat((i, s, t) => `${two(1 + Math.floor(i / 100))}/03/2025, 10:${two(i % 60)} - ${s}: ${t}`, { count: 1500, text: () => 'word '.repeat(700) }), undefined, true)
    const sent = result.aiChunks!
    expect(result.totals.messages).toBe(1500)
    expect(sent).toHaveLength(21)
    expect(sent.reduce((sum, chunk) => sum + chunk.text.length, 0)).toBeLessThan(4_000_000)
    expect(sent[0].text).toContain('[2025-03-01]')
    expect(sent.at(-1)!.text).toContain('[2025-03-15]')
  }, 30000) // four million characters take a while on a busy machine
})

describe('the biggest laugh', () => {
  const at = (minute: number, sender: string, text: string) => `05/03/2025, 10:${two(minute)} - ${sender}: ${text}`
  const filler = Array.from({ length: 10 }, (_, i) => at(i, i % 2 ? 'Ada' : 'Bola', 'ordinary talk'))
  const moment = async (lines: string[]) => (await parse([...filler, ...lines].join('\n'))).laughMoment

  it('counts people, not emojis', async () => {
    const found = await moment([at(20, 'Ada', 'the bus story'), at(20, 'Bola', '😂'.repeat(30)), at(21, 'Chidi', '😂😂')])
    expect(found).toMatchObject({ text: 'the bus story', responders: 2, responses: 2 })
  })

  it('does not call one person laughing a moment', async () => {
    expect(await moment([at(20, 'Ada', 'the bus story'), at(20, 'Bola', '😂'.repeat(32))])).toBeUndefined()
  })

  it('gives each laugh to the closest message only', async () => {
    const found = await moment([at(20, 'Ada', 'an earlier remark'), at(21, 'Dayo', 'the real joke'), at(21, 'Bola', 'lmao'), at(22, 'Chidi', '😂')])
    expect(found?.text).toBe('the real joke')
  })

  it('does not pass laughter at a photo back to older text', async () => {
    expect(await moment([at(20, 'Ada', 'an earlier remark'), at(21, 'Dayo', '<Media omitted>'), at(21, 'Bola', '😂'), at(22, 'Chidi', '😂')])).toBeUndefined()
  })
})

describe('a laughing pile-on', () => {
  it('reaches the message that caused it past a long run of reactions', async () => {
    const at = (minute: number, sender: string, text: string) => `05/03/2025, 10:${two(minute)} - ${sender}: ${text}`
    const lines = [...Array.from({ length: 10 }, (_, i) => at(i, 'Ada', 'ordinary talk')), at(20, 'Ada', 'the bus left without the driver 😂'), ...Array.from({ length: 9 }, (_, i) => at(21, `Friend ${String.fromCharCode(65 + i)}`, i % 2 ? 'omo 😂' : '😂😂'))]
    expect((await parse(lines.join('\n'))).laughMoment).toMatchObject({ text: 'the bus left without the driver 😂', responders: 9 })
  })
})

describe('replies under the biggest laugh', () => {
  it('quotes one safe reply from each of up to three people, even a bare emoji', async () => {
    const at = (minute: number, sender: string, text: string) => `05/03/2025, 10:${two(minute)} - ${sender}: ${text}`
    const lines = [...Array.from({ length: 10 }, (_, i) => at(i, 'Ada', 'ordinary talk')), at(20, 'Ada', 'the bus story'),
      at(20, 'Bola', '😂'), at(20, 'Bola', 'lmao again'), at(21, 'Chidi', 'haha call 08012345678'), at(21, 'Dayo', 'omo 😂'), at(22, 'Efe', 'lol'), at(22, 'Femi', 'lmao')]
    const found = (await parse(lines.join('\n'))).laughMoment!
    expect(found.replies?.map((reply) => reply.text)).toEqual(['😂', 'omo 😂', 'lol'])
    expect(found.responders).toBe(5)
  })
})
