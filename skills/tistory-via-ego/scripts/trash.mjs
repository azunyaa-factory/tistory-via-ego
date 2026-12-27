/**
 * Moving comments the user picked to Tistory's comment trash, one press per comment, the way a
 * person does it on the comment page. The trash page keeps them, so the user can restore them.
 * Nothing here empties the trash, blocks a writer or deletes for good.
 */
import { click, failure, hash, requireThat as check } from './common.mjs'
import { list } from './reader.mjs'

const PAGES = 40
/** A real page needs short pauses between steps. Tests leave them out. */
export const timing = { pace: 1 }
const wait = (ms) => new Promise((r) => setTimeout(r, ms * timing.pace))
const plain = (s) => String(s ?? '').replace(/\s+/g, '')

/** Check a request before any tab opens. Only comments already gathered in the store count. */
export function pickComments(ids, known) {
  check(Array.isArray(ids) && ids.length && ids.length <= 50, 'trash에는 사용자가 고른 댓글 id를 1개에서 50개까지 적으세요')
  return [...new Set(ids.map(Number))].map((id) => {
    const row = known.get(id)
    check(row, '모아 둔 댓글에 없는 번호: ' + id)
    check(!row.owner, '글쓴이의 댓글은 옮기지 않습니다: ' + id)
    const replies = [...known.values()].filter((x) => x.parent === id).length
    return { id, name: row.name, written: row.written, post: row.post, text: row.text, ...(replies && { replies }) }
  })
}
export const codeOf = (site, want) => hash(JSON.stringify([site, want.map((x) => [x.id, x.text])])).slice(0, 12)

// The comment page says who wrote it and what, so an id is never trusted alone.
async function seek(p, site, want, kind = 'comments') {
  const found = new Map()
  for (let page = 1; page <= PAGES && found.size < want.length; page++) {
    if (page > 1) await wait(700)
    const { rows, next } = await list(p, site, kind, { page })
    for (const x of want) {
      const row = rows.find((r) => Number(r.id) === x.id)
      if (!row) continue
      check(plain(row.comment) === plain(x.text), '관리 화면의 댓글 내용이 모아 둔 것과 다릅니다: ' + x.id + '. 댓글을 다시 모으세요')
      found.set(x.id, page)
    }
    if (!next) break
  }
  return found
}
/** Look only. Every comment must be on the page before the user is asked. */
export async function findComments(p, site, want) {
  const found = await seek(p, site, want)
  const missing = want.filter((x) => !found.has(x.id)).map((x) => x.id)
  check(!missing.length, '댓글 관리 화면에서 찾지 못했습니다: ' + missing.join(', ') + '. 이미 지웠거나 너무 오래된 댓글입니다. 빼고 다시 실행하세요')
  return found
}

const mark = (p, id) =>
  p.evaluate((id) => {
    document.querySelectorAll('[data-tc-trash]').forEach((x) => delete x.dataset.tcTrash)
    const li = document.getElementById(String(id))?.closest('li')
    // A paid comment has a button that deletes for good in the same place.
    const button = [...(li?.querySelectorAll('.info_btn a') ?? [])].filter((a) => a.textContent.trim() === '휴지통')
    if (button.length !== 1) return false
    li.dataset.tcTrash = 'row'
    button[0].dataset.tcTrash = 'button'
    return true
  }, id)

/** Move them. From the last page to the first, so that the pages still to come do not shift. */
export async function trashComments(p, site, want, moved = () => {}) {
  const found = await findComments(p, site, want)
  const done = []
  const order = [...want].sort((a, b) => found.get(b.id) - found.get(a.id))
  for (const x of order) {
    let pressed = false
    try {
      await wait(700)
      const { rows } = await list(p, site, 'comments', { page: found.get(x.id) })
      check(rows.some((r) => Number(r.id) === x.id && plain(r.comment) === plain(x.text)), '댓글의 자리가 바뀌었습니다')
      check(await mark(p, x.id), '휴지통 버튼을 찾지 못했습니다')
      await p.hover('[data-tc-trash=row]')
      await wait(300)
      pressed = true
      await click(p, '[data-tc-trash=button]', '댓글을 휴지통으로')
      await p.waitForFunction((id) => !document.getElementById(String(id)), x.id, { timeout: 10000 })
    } catch (e) {
      throw failure(
        (pressed ? '휴지통 버튼을 눌렀지만 결과를 확인하지 못했습니다: ' : '옮기기 전에 멈췄습니다: ') + x.id + ' (' + e.message + '). 이미 옮긴 댓글: ' +
          (done.join(', ') || '없음') + '. 다시 실행하지 말고 댓글 관리와 댓글 휴지통 화면을 직접 확인하세요',
        'TRASH_UNSURE',
      )
    }
    done.push(x.id)
    moved(x.id)
  }
  // The row leaving the page is what a person sees. The trash page is the proof.
  const kept = await seek(p, site, want, 'trash').catch(() => new Map())
  const unseen = want.filter((x) => !kept.has(x.id)).map((x) => x.id)
  if (unseen.length)
    throw failure('목록에서는 사라졌지만 댓글 휴지통에서 찾지 못했습니다: ' + unseen.join(', ') + '. 다시 실행하지 말고 댓글 휴지통 화면을 직접 확인하세요', 'TRASH_UNSURE')
  return done
}
