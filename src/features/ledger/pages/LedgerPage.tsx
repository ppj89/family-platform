import { type CSSProperties, FormEvent, type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import { HiChevronDown, HiOutlineCalculator, HiOutlineX } from 'react-icons/hi'
import { apiActionMessage, isAuthError } from '../../../shared/api/client'
import { ConfirmDialog, DatePickerField, ToastMessage } from '../../../shared/components'
import { COMMON_CODE_GROUPS, FAMILY_MEMBER_OPTIONS, LEDGER_CATEGORIES, LEDGER_ENTRY_TYPE_OPTIONS, LEDGER_PAYMENT_METHODS } from '../../../shared/constants/commonCodes'
import { useCommonCodeOptions, useCommonCodeSelectOptions } from '../../../shared/hooks'
import { monthRange, parseDateKey, todayKey } from '../../../shared/utils/date'
import { formatNumberInput, normalizeAmount } from '../../../shared/utils/number'
import { createLedgerEntry, deleteLedgerEntry, getLedgerSummary, listLedgerEntries, updateLedgerEntry } from '../api/ledger'
import {
  isNotificationCaptureEnabled,
  isNotificationCaptureSupported,
  loadCaptureQueue,
  openNotificationCaptureSettings,
  saveCaptureQueue,
  syncCaptureQueue,
  type CapturedNotification,
} from '../../../shared/native/notificationCapture'
import { LedgerStatisticsDialog } from '../components/LedgerStatisticsDialog'
import type { LedgerEntry, LedgerPayload, LedgerSummary } from '../types'
import './ledger-page.css'

type LedgerQueryMode = 'month' | 'period'
type ConfirmState = 'save' | 'detail-save' | 'delete' | null
type DetailMode = 'view' | 'edit'
type LedgerSelectOption = { label: string; value: string }
type QuickNavPosition = { x: number; y: number }
type CalculatorOperator = '+' | '-' | '×' | '÷'
type LedgerFilter = {
  title: string
  entryType: string
  category: string
  paymentMethod: string
  memberName: string
  memo: string
  amountMin: string
  amountMax: string
}

// v5 drops positions that were accidentally saved while the software keyboard
// had resized the viewport. New drag positions are only clamped on width changes.
const quickNavPositionKey = 'family-platform-ledger-quick-nav-position-v5'
const emptyLedgerFilter = (): LedgerFilter => ({
  title: '',
  entryType: '',
  category: '',
  paymentMethod: '',
  memberName: '',
  memo: '',
  amountMin: '',
  amountMax: '',
})

function readQuickNavPosition() {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(quickNavPositionKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<QuickNavPosition>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null
    return parsed as QuickNavPosition
  } catch {
    return null
  }
}

type ParsedLedgerSms = {
  amount: number
  title: string
  entryType: LedgerPayload['entryType']
  category?: string
  paymentMethod?: string
  transactionDate?: string
}

const weekdays = ['일', '월', '화', '수', '목', '금', '토']
const smsCardWords =
  /국민|KB|신한|삼성|현대|롯데|우리|하나|BC|비씨|NH|농협|카카오뱅크|토스|체크카드|카드|승인|이용|사용|일시불|취소|결제|알림|ARS|고객|누적|잔액|한도|포인트|(?<![가-힣])원|KRW|출금|입금|오전|오후|온라인|모바일|완료|성공|정상|되었습니다|됐습니다|되었어요/gi
const smsNoiseLine =
  /잔액|누적|한도|포인트|승인번호|카드번호|문의|고객센터|할부|월\s*\d+회|URL|http|www/i
// "고객명 박*준님" — every KB국민카드-style approval text carries one of
// these masked-name lines, and until now nothing kept extractSmsTitle's
// line-position fallback from picking it over the actual merchant name
// line right above it: neither line matched any of the labeled-merchant
// patterns, so both fell through to the same "line index" scoring, and
// the masked-name line (later in the message) always won. Confirmed
// directly against a real KB카드 승인 text: title came out "명 박 준님"
// instead of "다이소철원동송점".
const smsCustomerNameLine = /고객명|본인\s*명의|[가-힣]\*[가-힣]/

const emptyPayload = (): LedgerPayload => ({
  title: '',
  entryType: 'expense',
  category: '식비',
  paymentMethod: '카드',
  memberName: '아빠',
  amount: 0,
  installmentMonths: 0,
  transactionDate: todayKey(),
  memo: '',
})

const emptySummary: LedgerSummary = { expense: 0, income: 0, total: 0 }

function money(value: number) {
  return `${Math.round(value || 0).toLocaleString('ko-KR')}원`
}

function signedMoney(item: LedgerEntry) {
  return `${item.entryType === 'income' ? '+' : '-'}${money(item.amount)}`
}

function signedTotalMoney(value: number) {
  if (value === 0) return money(0)
  return `${value > 0 ? '+' : '-'}${money(Math.abs(value))}`
}

function dailyTotal(items: LedgerEntry[]) {
  return items.reduce((sum, item) => sum + (item.entryType === 'income' ? item.amount : -item.amount), 0)
}

function sortEntries(items: LedgerEntry[]) {
  return [...items].sort((a, b) => `${b.transactionDate} ${b.createdAt}`.localeCompare(`${a.transactionDate} ${a.createdAt}`))
}

function formatDisplayDate(value: string) {
  const date = parseDateKey(value)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} (${weekdays[date.getDay()]})`
}

function formatMonthLabel(value: string) {
  const [year, month] = value.split('-')
  return `${year}년 ${Number(month)}월`
}

function groupEntriesByDate(items: LedgerEntry[]) {
  return sortEntries(items).reduce<Array<{ date: string; items: LedgerEntry[] }>>((groups, item) => {
    const found = groups.find((group) => group.date === item.transactionDate)
    if (found) found.items.push(item)
    else groups.push({ date: item.transactionDate, items: [item] })
    return groups
  }, [])
}

function toDateKey(year: number, month: number, day: number) {
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return ''
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function parseSmsDate(text: string) {
  const fullDate = text.match(/(20\d{2})\s*[년./-]\s*(\d{1,2})\s*[월./-]\s*(\d{1,2})\s*일?/)
  if (fullDate) return toDateKey(Number(fullDate[1]), Number(fullDate[2]), Number(fullDate[3]))

  const year = new Date().getFullYear()
  const koreanDate = text.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/)
  if (koreanDate) return toDateKey(year, Number(koreanDate[1]), Number(koreanDate[2]))

  const shortDate = text.match(/(?:^|[^\d])(\d{1,2})\s*[./-]\s*(\d{1,2})(?:[^\d]|$)/)
  if (shortDate) return toDateKey(year, Number(shortDate[1]), Number(shortDate[2]))

  return ''
}

function extractSmsAmount(text: string) {
  const matches = Array.from(text.matchAll(/(?:₩|KRW\s*)?(-?\d{1,3}(?:,\d{3})+|-?\d{4,}|-?\d+)\s*(원|KRW|￦)?/gi))
  const candidates = matches
    .map((match) => {
      const start = match.index ?? 0
      const end = start + match[0].length
      const context = text.slice(Math.max(0, start - 16), Math.min(text.length, end + 16))
      const amount = Math.abs(normalizeAmount(match[1]))
      const hasCurrency = Boolean(match[2]) || /[₩￦]/.test(match[0])
      const score =
        (hasCurrency ? 4 : 0) +
        (/승인|이용|사용|결제|출금|입금|지출|수입|금액/.test(context) ? 2 : 0) -
        (smsNoiseLine.test(context) ? 4 : 0) -
        (/^\d{1,2}$/.test(match[1].replace(/,/g, '')) ? 3 : 0)
      return { amount, score, hasCurrency }
    })
    .filter((candidate) => candidate.amount >= 100 && (candidate.hasCurrency || candidate.score > 0))
    .sort((a, b) => b.score - a.score || b.amount - a.amount)

  return candidates[0]?.amount || 0
}

function cleanSmsMerchantCandidate(value: string) {
  return value
    .replace(/\[[^\]]+]/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\d{4}\s*[년./-]\s*\d{1,2}\s*[월./-]\s*\d{1,2}\s*일?/g, ' ')
    .replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, ' ')
    .replace(/\d{1,2}\s*[:시]\s*\d{1,2}\s*분?/g, ' ')
    .replace(/(?:₩|KRW\s*)?-?\d{1,3}(?:,\d{3})+\s*(?:원|KRW|￦)?/gi, ' ')
    .replace(/-?\d{4,}\s*(?:원|KRW|￦)/gi, ' ')
    .replace(smsCardWords, ' ')
    .replace(/[^\w가-힣\s&().+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractSmsTitle(text: string) {
  const lines = text
    .split(/\r?\n|[|]/)
    .map((line) => line.trim())
    .filter(Boolean)

  const candidates: Array<{ value: string; score: number; index: number }> = []
  const addCandidate = (value: string, score: number, index: number) => {
    const cleaned = cleanSmsMerchantCandidate(value)
    if (!/[가-힣A-Za-z]/.test(cleaned) || cleaned.length < 2) return
    if (/^\d{3,}\b/.test(cleaned)) return
    candidates.push({ value: cleaned, score, index })
  }

  lines.forEach((line, index) => {
    // "가맹점: 상호명", "결제처: 상호명"처럼 카드사 앱이 라벨을 주는 형식.
    const labeledMerchant = line.match(/(?:가맹점|결제처|이용처|사용처|상호)\s*[:：]\s*(.+)$/i)
    if (labeledMerchant) addCandidate(labeledMerchant[1], 100, index)

    // 삼성카드처럼 "07/17 08:05 상호명"이 마지막에 오는 형식 및 한 줄 알림 형식.
    const dateTailMerchant = line.match(/(?:^|\s)\d{1,2}\s*[./-]\s*\d{1,2}(?:\s+\d{1,2}\s*:\s*\d{2})?\s+(.+)$/)
    if (dateTailMerchant) addCandidate(dateTailMerchant[1], 80, index)

    // "34,200원 상호명" 또는 "상호명 34,200원"처럼 금액 앞뒤에 가맹점이 오는 형식.
    const amountTailMerchant = line.match(/(?:₩|￦|KRW\s*)?-?\d{1,3}(?:,\d{3})+\s*(?:원|KRW|￦)?\s+(.+)$/i)
    if (amountTailMerchant) addCandidate(amountTailMerchant[1], 70, index)

    const amountHeadMerchant = line.match(/^(.+?)\s+(?:₩|￦|KRW\s*)?-?\d{1,3}(?:,\d{3})+\s*(?:원|KRW|￦)?(?:\s|$)/i)
    if (amountHeadMerchant) addCandidate(amountHeadMerchant[1], 60, index)

    // 위 형식이 아닌 카드사 알림도 마지막 가맹점 줄을 우선하되, 승인·카드번호 줄은 감점한다.
    const controlLine = /승인|취소|카드|일시불|할부|잔액|한도|누적|회원|본인/.test(line)
    // 마스킹된 고객명 줄("고객명 박*준님")은 더 낮게 감점해서, 승인/카드 같은
    // 통제 문구 줄보다도 확실히 밀리게 한다 — 실제 가맹점 줄과 같은 처리를
    // 받으면 메시지 내 위치(index)만으로 순위가 갈려 이 줄이 이겨버린다.
    const customerNameLine = smsCustomerNameLine.test(line)
    addCandidate(line, (customerNameLine ? -40 : controlLine ? -20 : 0) + index, index)
  })

  candidates.sort((a, b) => b.score - a.score || b.index - a.index)
  if (candidates[0]) return candidates[0].value.slice(0, 40)

  const collapsed = cleanSmsMerchantCandidate(text)
  const token = collapsed.split(' ').find((part) => /[가-힣A-Za-z]/.test(part) && part.length >= 2 && !/^\d{3,}\b/.test(part))
  return token ? token.slice(0, 40) : ''
}

function guessLedgerPaymentMethod(text: string) {
  if (/현금/.test(text)) return '현금'
  if (/카카오페이|네이버페이|토스페이|페이코|삼성페이|애플페이|간편결제/.test(text)) return '간편결제'
  if (/계좌|이체|송금|입금|출금/.test(text)) return '계좌이체'
  if (/카드|체크|승인|일시불/.test(text)) return '카드'
  return ''
}

function guessLedgerCategory(text: string) {
  const value = text.toLowerCase()
  if (/병원|약국|의원|치과|의료/.test(value)) return '의료'
  if (/학원|교육|학교|도서|문구/.test(value)) return '교육'
  if (/여행|숙박|호텔|항공|기차|ktx|펜션|리조트/.test(value)) return '여행'
  if (/교통|택시|버스|지하철|주차|주유|기름|하이패스|차량/.test(value)) return '교통'
  if (/마트|편의점|다이소|쿠팡|생활|슈퍼|올리브영/.test(value)) return '생활'
  if (
    /식비|식당|카페|커피|치킨|닭강정|통닭|찜닭|닭갈비|피자|버거|롯데리아|맥도날드|스타벅스|빽다방|이디야|빵|제과|베이커리|디저트|아이스크림|분식|떡볶이|김밥|순대|튀김|도시락|국밥|해장|탕|찌개|국수|냉면|칼국수|짬뽕|짜장|반점|중식|일식|초밥|스시|횟집|활어|족발|보쌈|곱창|막창|삼겹|갈비|고기|샤브|마라|한식|주점|호프|술집|포차|푸드|밥|저녁|점심|아침|분유/.test(
      value,
    )
  ) {
    return '식비'
  }
  return ''
}

function parseSmsText(text: string): ParsedLedgerSms {
  const isIncome = /입금|급여|환급|수입|이자|캐시백|환불/.test(text) && !/출금|결제|승인|사용|이용/.test(text)
  return {
    amount: extractSmsAmount(text),
    title: extractSmsTitle(text),
    entryType: isIncome ? 'income' : 'expense',
    category: guessLedgerCategory(text),
    paymentMethod: guessLedgerPaymentMethod(text),
    transactionDate: parseSmsDate(text),
  }
}

// The native listener queues anything with a money-shaped number and a
// transaction keyword, which still lets promotional/informational
// notifications through (a balance-check alert quoting an account
// balance, a "결제 관련 공지" notice, etc.) — same keyword vocabulary,
// but nothing a real amount can be extracted from. Filtered out below
// rather than showing "가맹점 미상 -0원" review rows for them.

// A single 온누리상품권/간편결제 purchase routinely fires 2-3 separate
// notifications for the exact same charge — the card company's own
// approval text, a "OO상품권 안내" text, and an app-specific "결제되었습니다"
// push — each from a different source app/package, so the native
// per-notification content dedup (exact text match) never catches them.
// Collapse anything with the same amount posted within this window into
// one entry; real back-to-back separate purchases of an identical amount
// essentially never land inside the same couple of minutes.
const DUPLICATE_WINDOW_MS = 3 * 60 * 1000

// Prefers a title that reads like an actual merchant name over the
// low-quality fallbacks extractSmsTitle falls back to when a message has
// no clearly-labeled merchant line: a masked customer name ("박*준님" ->
// "명 박 준님"), or a bare phone/service number ("센터 1670-1600").
function titleQuality(title: string) {
  if (!title) return 0
  if (/님$/.test(title)) return 1
  if (/^[가-힣\s]*\d[\d\s-]*$/.test(title)) return 1
  return 2
}

// The review row already shows the extracted merchant name as its heading,
// so the raw-text line underneath only earns its place when it carries
// something else (the amount line, the card/approval wording). Repeating
// the merchant there was just noise.
function captureSourceText(item: CapturedNotification, merchant: string) {
  const parts = [item.title, item.text]
    .map((part) => (part || '').trim())
    .filter((part, index, all) => part && part !== merchant && all.indexOf(part) === index)
  return parts.join(' · ')
}

function pruneToMoneyCaptures(items: CapturedNotification[]) {
  const parsed = items
    .map((item) => ({ item, parsed: parseSmsText(`${item.title}\n${item.text}`) }))
    .filter((entry) => entry.parsed.amount > 0)
    .sort((a, b) => a.item.postedAt - b.item.postedAt)

  const kept: CapturedNotification[] = []
  for (const entry of parsed) {
    const duplicateIndex = kept.findIndex((survivor) => {
      const survivorParsed = parseSmsText(`${survivor.title}\n${survivor.text}`)
      return (
        survivorParsed.amount === entry.parsed.amount &&
        survivorParsed.entryType === entry.parsed.entryType &&
        Math.abs(survivor.postedAt - entry.item.postedAt) <= DUPLICATE_WINDOW_MS
      )
    })
    if (duplicateIndex === -1) {
      kept.push(entry.item)
      continue
    }
    // Keep whichever of the two reads like a real merchant name.
    const survivor = kept[duplicateIndex]
    const survivorParsed = parseSmsText(`${survivor.title}\n${survivor.text}`)
    if (titleQuality(entry.parsed.title) > titleQuality(survivorParsed.title)) {
      kept[duplicateIndex] = entry.item
    }
  }

  if (kept.length !== items.length) saveCaptureQueue(kept)
  return kept
}

function LedgerCustomSelect({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: LedgerSelectOption[]
  value: string
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  // Same fix as the shared CustomSelect: flip the dropdown upward and cap
  // its height to whatever room is actually available, instead of always
  // opening downward and running under the sticky footer/off the screen.
  const [dropDirection, setDropDirection] = useState<{ upward: boolean; maxHeight: number } | null>(null)
  const rootRef = useRef<HTMLLabelElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const selectedOptionRef = useRef<HTMLButtonElement>(null)
  const selected = options.find((option) => option.value === value) ?? options[0]

  useEffect(() => {
    if (!open) return
    function closeOnOutside(event: MouseEvent | FocusEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', closeOnOutside)
    document.addEventListener('focusin', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', closeOnOutside)
      document.removeEventListener('focusin', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  useEffect(() => {
    if (!open || !triggerRef.current) {
      setDropDirection(null)
      return
    }
    const rect = triggerRef.current.getBoundingClientRect()
    const viewportHeight = window.innerHeight
    const wantedHeight = Math.min(options.length * 38 + 12, 260)
    const spaceBelow = viewportHeight - rect.bottom - 12
    const spaceAbove = rect.top - 12
    const upward = spaceBelow < wantedHeight && spaceAbove > spaceBelow
    setDropDirection({ upward, maxHeight: Math.max(120, Math.min(wantedHeight, upward ? spaceAbove : spaceBelow)) })
  }, [open, options.length])

  useEffect(() => {
    // Same fix as the shared CustomSelect (see its comment) but missing
    // here: opening a select near the bottom of the entry form's own
    // scrollable body left the dropdown hanging off the edge until the
    // user scrolled the form down by hand. Bring the trigger toward the
    // middle of the scrollable area on open so the dropdown has room.
    if (!open || !triggerRef.current) return
    triggerRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [open])

  useEffect(() => {
    // Long option lists (many categories, etc.) opened scrolled to the
    // top, leaving the currently selected option — often well down the
    // list — invisible until the user scrolled it into view themselves.
    if (!open) return
    const frame = window.requestAnimationFrame(() => {
      selectedOptionRef.current?.scrollIntoView({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => {
    // Opening a select near the bottom of this long form left its
    // dropdown hanging off the edge (or under the sticky footer) until
    // the user scrolled the form down by hand. Bring the trigger toward
    // the middle of the scrollable area on open instead.
    if (!open || !triggerRef.current) return
    triggerRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [open])

  return (
    <label className={`fp-field ledger-custom-select custom-select-field ${open ? 'open' : ''}`} ref={rootRef}>
      <span>{label}</span>
      <div className={`custom-select${open ? ' open' : ''}`}>
        <button ref={triggerRef} className={`custom-select-trigger${open ? ' open' : ''}`} type="button" onClick={() => setOpen((current) => !current)}>
          <span>{selected?.label || '선택'}</span>
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
          </svg>
        </button>
        <div
          className="custom-select-list"
          hidden={!open}
          style={
            dropDirection
              ? {
                  top: dropDirection.upward ? 'auto' : 'calc(100% + 6px)',
                  bottom: dropDirection.upward ? 'calc(100% + 6px)' : 'auto',
                  maxHeight: dropDirection.maxHeight,
                  overflowY: 'auto',
                }
              : undefined
          }
        >
          {options.map((option) => {
            const isSelected = option.value === selected?.value
            return (
              <button
                className={isSelected ? 'selected' : ''}
                key={option.value}
                ref={isSelected ? selectedOptionRef : undefined}
                type="button"
                onClick={() => {
                  onChange(option.value)
                  setOpen(false)
                }}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      </div>
    </label>
  )
}

function calculate(left: number, right: number, operator: CalculatorOperator) {
  if (operator === '+') return left + right
  if (operator === '-') return left - right
  if (operator === '×') return left * right
  if (right === 0) return null
  return left / right
}

function formatCalculatorValue(value: number) {
  if (!Number.isFinite(value)) return '오류'
  const rounded = Math.round(value * 1_000_000_000) / 1_000_000_000
  return String(rounded)
}

function formatCalculatorDisplay(value: string) {
  if (value === '오류') return value
  const negative = value.startsWith('-')
  const unsigned = negative ? value.slice(1) : value
  const [integer = '0', decimal] = unsigned.split('.')
  const groupedInteger = (integer || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${negative ? '-' : ''}${groupedInteger}${decimal === undefined ? '' : `.${decimal}`}`
}

export default function LedgerPage() {
  const today = todayKey()
  const currentMonth = today.slice(0, 7)
  const quickNavRef = useRef<HTMLElement | null>(null)
  const quickNavDragRef = useRef({
    pointerId: -1,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
    moved: false,
  })
  const suppressQuickNavClickRef = useRef(false)
  const quickNavViewportWidthRef = useRef(typeof window === 'undefined' ? 0 : window.innerWidth)
  const quickNavVisibleHeightRef = useRef(
    typeof window === 'undefined' ? 0 : (window.visualViewport?.height || window.innerHeight),
  )
  const ledgerTopRef = useRef<HTMLElement | null>(null)
  const ledgerListEndRef = useRef<HTMLDivElement | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const [queryMode, setQueryMode] = useState<LedgerQueryMode>('month')
  const [monthValue, setMonthValue] = useState(currentMonth)
  const [periodStart, setPeriodStart] = useState(`${currentMonth}-01`)
  const [periodEnd, setPeriodEnd] = useState(today)
  const [isSmsParserOpen, setIsSmsParserOpen] = useState(false)
  const [isFilterDialogOpen, setIsFilterDialogOpen] = useState(false)
  const [smsText, setSmsText] = useState('')
  const [smsMessage, setSmsMessage] = useState('')
  // Card/payment notifications picked up automatically on Android, held for
  // review rather than written straight into the ledger — a misread would
  // otherwise be indistinguishable from a real entry.
  const [capturedItems, setCapturedItems] = useState<CapturedNotification[]>([])
  const [isCaptureDialogOpen, setIsCaptureDialogOpen] = useState(false)
  // Several captured payments ticked to be saved as one summed entry (a
  // single purchase often arrives as 2-3 separate approvals). The merge
  // ids stay queued until the combined entry is actually saved.
  const [selectedCaptureIds, setSelectedCaptureIds] = useState<string[]>([])
  const [mergeCaptureIds, setMergeCaptureIds] = useState<string[]>([])
  const [captureEnabled, setCaptureEnabled] = useState(true)
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>(() => emptyLedgerFilter())
  const [filterDraft, setFilterDraft] = useState<LedgerFilter>(() => emptyLedgerFilter())
  const [entries, setEntries] = useState<LedgerEntry[]>([])
  const [summary, setSummary] = useState<LedgerSummary>(emptySummary)
  const [form, setForm] = useState<LedgerPayload>(() => emptyPayload())
  const [installmentMonthsText, setInstallmentMonthsText] = useState('0')
  const [isEntryDialogOpen, setIsEntryDialogOpen] = useState(false)
  const [isCalculatorOpen, setIsCalculatorOpen] = useState(false)
  // Which amount field '입력' should write the calculator result into —
  // null when the calculator was opened standalone (the quick-nav
  // button), with no open form to apply it to.
  const [calculatorTarget, setCalculatorTarget] = useState<'entry' | 'detail' | null>(null)
  const [isStatisticsOpen, setIsStatisticsOpen] = useState(false)
  const [calculatorDisplay, setCalculatorDisplay] = useState('0')
  const [calculatorStoredValue, setCalculatorStoredValue] = useState<number | null>(null)
  const [calculatorOperator, setCalculatorOperator] = useState<CalculatorOperator | null>(null)
  const [calculatorAwaitingOperand, setCalculatorAwaitingOperand] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [selectedEntry, setSelectedEntry] = useState<LedgerEntry | null>(null)
  const [detailMode, setDetailMode] = useState<DetailMode>('view')
  const [detailForm, setDetailForm] = useState<LedgerPayload>(() => emptyPayload())
  const [loading, setLoading] = useState(false)
  const [ledgerActionLoading, setLedgerActionLoading] = useState(false)
  const [message, setMessage] = useState('')
  const [isQuickNavOpen, setIsQuickNavOpen] = useState(false)
  const [isQuickNavDragging, setIsQuickNavDragging] = useState(false)
  const [isQuickNavKeyboardOpen, setIsQuickNavKeyboardOpen] = useState(false)
  const [quickNavPosition, setQuickNavPosition] = useState<QuickNavPosition | null>(() => readQuickNavPosition())
  const [confirmAction, setConfirmAction] = useState<ConfirmState>(null)
  const [pendingDelete, setPendingDelete] = useState<LedgerEntry | null>(null)
  const ledgerEntryTypeOptions = useCommonCodeSelectOptions(COMMON_CODE_GROUPS.ledgerEntryTypes, LEDGER_ENTRY_TYPE_OPTIONS)
  const ledgerCategoryOptions = useCommonCodeOptions(COMMON_CODE_GROUPS.ledgerCategories, LEDGER_CATEGORIES)
  const ledgerPaymentMethodOptions = useCommonCodeOptions(COMMON_CODE_GROUPS.ledgerPaymentMethods, LEDGER_PAYMENT_METHODS)
  const familyMemberOptions = useCommonCodeOptions(COMMON_CODE_GROUPS.ledgerMembers, FAMILY_MEMBER_OPTIONS)

  const range = useMemo(() => {
    if (queryMode === 'period') return { startDate: periodStart, endDate: periodEnd }
    return monthRange(parseDateKey(`${monthValue}-01`))
  }, [monthValue, periodEnd, periodStart, queryMode])
  const hasLedgerFilter = useMemo(() => Object.values(ledgerFilter).some((value) => Boolean(value.trim())), [ledgerFilter])
  const filteredEntries = useMemo(() => {
    const titleKeyword = ledgerFilter.title.trim().toLocaleLowerCase('ko-KR')
    const memoKeyword = ledgerFilter.memo.trim().toLocaleLowerCase('ko-KR')
    const amountMin = ledgerFilter.amountMin ? Number(ledgerFilter.amountMin) : null
    const amountMax = ledgerFilter.amountMax ? Number(ledgerFilter.amountMax) : null
    return entries.filter((item) => {
      if (titleKeyword && !item.title.toLocaleLowerCase('ko-KR').includes(titleKeyword)) return false
      if (ledgerFilter.entryType && item.entryType !== ledgerFilter.entryType) return false
      if (ledgerFilter.category && item.category !== ledgerFilter.category) return false
      if (ledgerFilter.paymentMethod && item.paymentMethod !== ledgerFilter.paymentMethod) return false
      if (ledgerFilter.memberName && item.memberName !== ledgerFilter.memberName) return false
      if (memoKeyword && !(item.memo || '').toLocaleLowerCase('ko-KR').includes(memoKeyword)) return false
      if (amountMin !== null && item.amount < amountMin) return false
      if (amountMax !== null && item.amount > amountMax) return false
      return true
    })
  }, [entries, ledgerFilter])
  const visibleSummary = useMemo<LedgerSummary>(() => {
    if (!hasLedgerFilter) return summary
    return filteredEntries.reduce<LedgerSummary>((nextSummary, item) => ({
      expense: nextSummary.expense + (item.entryType === 'expense' ? item.amount : 0),
      income: nextSummary.income + (item.entryType === 'income' ? item.amount : 0),
      total: nextSummary.total + (item.entryType === 'income' ? item.amount : -item.amount),
    }), emptySummary)
  }, [filteredEntries, hasLedgerFilter, summary])
  const groupedEntries = useMemo(() => groupEntriesByDate(filteredEntries), [filteredEntries])
  const isLedgerActionLoading = ledgerActionLoading
  const quickNavStyle = quickNavPosition
    ? ({ left: `${quickNavPosition.x}px`, top: `${quickNavPosition.y}px` } satisfies CSSProperties)
    : undefined

  function clampQuickNavPosition(x: number, y: number) {
    const rect = quickNavRef.current?.getBoundingClientRect()
    const width = rect?.width || 44
    const height = rect?.height || 44
    const margin = 8
    return {
      x: Math.min(Math.max(margin, x), Math.max(margin, window.innerWidth - width - margin)),
      y: Math.min(Math.max(margin, y), Math.max(margin, window.innerHeight - height - margin)),
    }
  }

  function storeQuickNavPosition(position: QuickNavPosition) {
    try {
      window.localStorage.setItem(quickNavPositionKey, JSON.stringify(position))
    } catch {
      // The button remains movable even if browser storage is unavailable.
    }
  }

  function startQuickNavDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return
    const rect = quickNavRef.current?.getBoundingClientRect()
    if (!rect) return
    quickNavDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setIsQuickNavDragging(true)
  }

  function moveQuickNav(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = quickNavDragRef.current
    if (drag.pointerId !== event.pointerId) return
    const diffX = event.clientX - drag.startX
    const diffY = event.clientY - drag.startY
    if (Math.abs(diffX) + Math.abs(diffY) > 4) {
      drag.moved = true
      suppressQuickNavClickRef.current = true
    }
    if (!drag.moved) return
    setQuickNavPosition(clampQuickNavPosition(drag.originX + diffX, drag.originY + diffY))
  }

  function stopQuickNavDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = quickNavDragRef.current
    if (drag.pointerId !== event.pointerId) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    setIsQuickNavDragging(false)
    quickNavDragRef.current.pointerId = -1
    if (!drag.moved) return
    const rect = quickNavRef.current?.getBoundingClientRect()
    if (!rect) return
    const position = clampQuickNavPosition(rect.left, rect.top)
    setQuickNavPosition(position)
    storeQuickNavPosition(position)
  }

  useEffect(() => {
    function clampOnResize() {
      const viewportWidth = window.innerWidth
      // Opening the keyboard changes height, not width. Do not clamp or store a
      // drag position in that state, otherwise the button remains mid-screen.
      if (viewportWidth === quickNavViewportWidthRef.current) return
      quickNavViewportWidthRef.current = viewportWidth
      setQuickNavPosition((current) => {
        if (!current) return current
        const position = clampQuickNavPosition(current.x, current.y)
        storeQuickNavPosition(position)
        return position
      })
    }

    window.addEventListener('resize', clampOnResize)
    return () => window.removeEventListener('resize', clampOnResize)
  }, [])

  useEffect(() => {
    function syncKeyboardState() {
      const visibleHeight = window.visualViewport?.height || window.innerHeight
      if (visibleHeight >= quickNavVisibleHeightRef.current) {
        quickNavVisibleHeightRef.current = visibleHeight
      }
      setIsQuickNavKeyboardOpen(visibleHeight < quickNavVisibleHeightRef.current - 120)
    }

    syncKeyboardState()
    window.addEventListener('resize', syncKeyboardState)
    window.visualViewport?.addEventListener('resize', syncKeyboardState)
    return () => {
      window.removeEventListener('resize', syncKeyboardState)
      window.visualViewport?.removeEventListener('resize', syncKeyboardState)
    }
  }, [])

  useEffect(() => {
    if (!quickNavPosition) return
    const frame = window.requestAnimationFrame(() => {
      setQuickNavPosition((current) => {
        if (!current) return current
        const position = clampQuickNavPosition(current.x, current.y)
        storeQuickNavPosition(position)
        return position
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [isQuickNavOpen])

  useEffect(() => {
    if (!isNotificationCaptureSupported()) return
    // Load whatever is already waiting first, so the badge is right on the
    // very first paint, then drain anything the listener caught while the
    // app was closed.
    setCapturedItems(pruneToMoneyCaptures(loadCaptureQueue()))
    const drain = () => {
      void syncCaptureQueue().then((items) => setCapturedItems(pruneToMoneyCaptures(items)))
      void isNotificationCaptureEnabled().then(setCaptureEnabled)
    }
    drain()
    // The listener keeps running with the app backgrounded, so re-drain
    // every time the user comes back rather than only on mount.
    const onVisible = () => {
      if (document.visibilityState === 'visible') drain()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  async function reloadLedger() {
    setLoading(true)
    setMessage('')
    try {
      const [nextSummary, nextEntries] = await Promise.all([
        getLedgerSummary(range.startDate, range.endDate),
        listLedgerEntries(range.startDate, range.endDate),
      ])
      setSummary(nextSummary)
      setEntries(sortEntries(nextEntries))
    } catch (error) {
      if (isAuthError(error)) {
        setSummary(emptySummary)
        setEntries([])
        return
      }
      setMessage(apiActionMessage(error, '가계부 내역을 불러오지 못했습니다.'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reloadLedger()
  }, [range.startDate, range.endDate])

  function focusForm() {
    window.setTimeout(() => {
      titleInputRef.current?.focus({ preventScroll: true })
    }, 0)
  }

  function scrollLedgerTop() {
    ledgerTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setIsQuickNavOpen(false)
  }

  function scrollLedgerListEnd() {
    ledgerListEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    setIsQuickNavOpen(false)
  }

  function startCreateEntry() {
    if (editingId) {
      setEditingId(null)
      setForm(emptyPayload())
      setInstallmentMonthsText('0')
    }
    if (!editingId) setInstallmentMonthsText(String(form.installmentMonths ?? 0))
    setIsQuickNavOpen(false)
    setIsEntryDialogOpen(true)
    focusForm()
  }

  function closeEntryDialog() {
    if (isLedgerActionLoading) return
    if (editingId) resetForm()
    setMergeCaptureIds([])
    setIsEntryDialogOpen(false)
  }

  function resetCalculator() {
    setCalculatorDisplay('0')
    setCalculatorStoredValue(null)
    setCalculatorOperator(null)
    setCalculatorAwaitingOperand(false)
  }

  function openCalculator(target: 'entry' | 'detail' | null = null) {
    setIsQuickNavOpen(false)
    resetCalculator()
    setCalculatorTarget(target)
    setIsCalculatorOpen(true)
  }

  function closeCalculator() {
    setIsCalculatorOpen(false)
    setCalculatorTarget(null)
  }

  function applyCalculatorResult() {
    const amount = Math.abs(normalizeAmount(calculatorDisplay))
    if (calculatorTarget === 'entry') {
      setForm((value) => ({ ...value, amount }))
    } else if (calculatorTarget === 'detail') {
      setDetailForm((value) => ({ ...value, amount }))
    } else {
      // Opened standalone from the quick nav: hand the result to a new
      // entry, same as pressing the calculator button inside the entry popup.
      const base = editingId ? emptyPayload() : form
      setEditingId(null)
      setForm({ ...base, amount })
      setInstallmentMonthsText(String(base.installmentMonths ?? 0))
      setIsEntryDialogOpen(true)
      focusForm()
    }
    closeCalculator()
  }

  function openStatistics() {
    setIsStatisticsOpen(true)
  }

  function inputCalculatorDigit(digit: string) {
    setCalculatorDisplay((current) => {
      if (current === '오류' || calculatorAwaitingOperand) return digit
      if (current === '0') return digit
      return `${current}${digit}`.slice(0, 16)
    })
    setCalculatorAwaitingOperand(false)
  }

  function inputCalculatorDecimal() {
    setCalculatorDisplay((current) => {
      if (current === '오류' || calculatorAwaitingOperand) return '0.'
      if (current.includes('.') || current.length >= 16) return current
      return `${current}.`
    })
    setCalculatorAwaitingOperand(false)
  }

  function deleteCalculatorDigit() {
    // Right after an operator the display still shows the first operand,
    // so there is nothing typed to delete — undo the operator instead.
    // Right after "=" the result is editable like a typed number.
    if (calculatorAwaitingOperand && calculatorOperator) {
      setCalculatorOperator(null)
      setCalculatorStoredValue(null)
      setCalculatorAwaitingOperand(false)
      return
    }
    setCalculatorDisplay((current) => {
      if (current === '오류') return '0'
      const next = current.slice(0, -1)
      return !next || next === '-' ? '0' : next
    })
    setCalculatorAwaitingOperand(false)
  }

  function inputCalculatorOperator(nextOperator: CalculatorOperator) {
    const currentValue = Number(calculatorDisplay)
    if (!Number.isFinite(currentValue)) {
      resetCalculator()
      return
    }
    if (calculatorStoredValue !== null && calculatorOperator && !calculatorAwaitingOperand) {
      const result = calculate(calculatorStoredValue, currentValue, calculatorOperator)
      if (result === null) {
        setCalculatorDisplay('오류')
        setCalculatorStoredValue(null)
        setCalculatorOperator(null)
        setCalculatorAwaitingOperand(true)
        return
      }
      setCalculatorDisplay(formatCalculatorValue(result))
      setCalculatorStoredValue(result)
    } else if (calculatorStoredValue === null) {
      setCalculatorStoredValue(currentValue)
    }
    setCalculatorOperator(nextOperator)
    setCalculatorAwaitingOperand(true)
  }

  function resolveCalculator() {
    if (!calculatorOperator || calculatorStoredValue === null || calculatorAwaitingOperand) return
    const currentValue = Number(calculatorDisplay)
    const result = calculate(calculatorStoredValue, currentValue, calculatorOperator)
    setCalculatorDisplay(result === null ? '오류' : formatCalculatorValue(result))
    setCalculatorStoredValue(null)
    setCalculatorOperator(null)
    setCalculatorAwaitingOperand(true)
  }

  function toggleCalculatorSign() {
    setCalculatorDisplay((current) => {
      if (current === '0' || current === '오류') return current === '오류' ? '0' : current
      return current.startsWith('-') ? current.slice(1) : `-${current}`
    })
  }

  function applyCalculatorPercent() {
    setCalculatorDisplay((current) => {
      const value = Number(current)
      return Number.isFinite(value) ? formatCalculatorValue(value / 100) : '0'
    })
    setCalculatorAwaitingOperand(false)
  }

  function payloadFromEntry(item: LedgerEntry): LedgerPayload {
    return {
      title: item.title,
      entryType: item.entryType,
      category: item.category || ledgerCategoryOptions[0] || '기타',
      paymentMethod: item.paymentMethod || ledgerPaymentMethodOptions[0] || '기타',
      memberName: item.memberName || familyMemberOptions[0] || '아빠',
      amount: item.amount,
      installmentMonths: 0,
      transactionDate: item.transactionDate,
      memo: item.memo || '',
    }
  }

  function normalizePayload(payload: LedgerPayload): LedgerPayload {
    return {
      ...payload,
      title: payload.title.trim(),
      category: payload.category || null,
      paymentMethod: payload.paymentMethod || null,
      memberName: payload.memberName?.trim() || null,
      memo: payload.memo?.trim() || null,
      installmentMonths:
        payload.entryType === 'expense'
          ? Math.min(60, Math.max(1, Math.trunc(payload.installmentMonths || 1)))
          : 1,
    }
  }

  function openLedgerDetail(item: LedgerEntry) {
    setSelectedEntry(item)
    setDetailMode('view')
    setDetailForm(payloadFromEntry(item))
  }

  function closeLedgerDetail() {
    setSelectedEntry(null)
    setDetailMode('view')
  }

  function startDetailEdit() {
    if (!selectedEntry) return
    setDetailForm(payloadFromEntry(selectedEntry))
    setDetailMode('edit')
  }

  function resetForm() {
    setEditingId(null)
    setForm(emptyPayload())
    setInstallmentMonthsText('0')
  }

  function validatePayload(payload: LedgerPayload) {
    if (!payload.title.trim()) return '내용을 입력해주세요.'
    if (!payload.transactionDate) return '거래일을 선택해주세요.'
    if (!payload.amount) return '금액을 입력해주세요.'
    return ''
  }

  function validateForm() {
    return validatePayload(form)
  }

  function requestSave(event: FormEvent) {
    event.preventDefault()
    const validation = validateForm()
    if (validation) {
      setMessage(validation)
      return
    }
    setConfirmAction('save')
  }

  async function confirmSave() {
    setConfirmAction(null)
    setLedgerActionLoading(true)
    setLoading(true)
    setMessage('')
    const wasEditing = Boolean(editingId)
    try {
      const payload = normalizePayload(form)
      if (editingId) await updateLedgerEntry(editingId, payload)
      else await createLedgerEntry(payload)
      // A summed entry replaces the captures it was built from.
      if (!wasEditing && mergeCaptureIds.length) {
        dropCaptures(mergeCaptureIds)
        setMergeCaptureIds([])
      }
      resetForm()
      await reloadLedger()
      setIsEntryDialogOpen(false)
      setMessage(
        wasEditing
          ? '가계부 내역을 수정했습니다.'
          : (payload.installmentMonths ?? 1) > 1
            ? `${payload.installmentMonths ?? 1}개월 할부 내역을 추가했습니다.`
            : '가계부 내역을 추가했습니다.',
      )
    } catch (error) {
      setMessage(apiActionMessage(error, wasEditing ? '가계부 수정에 실패했습니다.' : '가계부 추가에 실패했습니다.'))
    } finally {
      setLedgerActionLoading(false)
      setLoading(false)
    }
  }

  function requestDetailSave(event: FormEvent) {
    event.preventDefault()
    if (!selectedEntry) return
    const validation = validatePayload(detailForm)
    if (validation) {
      setMessage(validation)
      return
    }
    setConfirmAction('detail-save')
  }

  async function confirmDetailSave() {
    if (!selectedEntry) return
    setConfirmAction(null)
    setLedgerActionLoading(true)
    setLoading(true)
    setMessage('')
    try {
      const payload = normalizePayload(detailForm)
      const updatedEntry = await updateLedgerEntry(selectedEntry.id, payload)
      await reloadLedger()
      setSelectedEntry(updatedEntry)
      setDetailForm(payloadFromEntry(updatedEntry))
      setDetailMode('view')
      setMessage('가계부 내역을 수정했습니다.')
    } catch (error) {
      setMessage(apiActionMessage(error, '가계부 수정에 실패했습니다.'))
    } finally {
      setLedgerActionLoading(false)
      setLoading(false)
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return
    setConfirmAction(null)
    setLedgerActionLoading(true)
    setLoading(true)
    setMessage('')
    try {
      await deleteLedgerEntry(pendingDelete.id)
      if (editingId === pendingDelete.id) resetForm()
      if (selectedEntry?.id === pendingDelete.id) closeLedgerDetail()
      await reloadLedger()
      setMessage('가계부 내역을 삭제했습니다.')
    } catch (error) {
      setMessage(apiActionMessage(error, '가계부 삭제에 실패했습니다.'))
    } finally {
      setPendingDelete(null)
      setLedgerActionLoading(false)
      setLoading(false)
    }
  }

  function requestDelete(item: LedgerEntry) {
    setPendingDelete(item)
    setConfirmAction('delete')
  }

  function autofillFromSms() {
    const parsed = parseSmsText(smsText)
    if (!parsed.title && !parsed.amount && !parsed.transactionDate) {
      setSmsMessage('추출할 금액이나 가맹점 후보를 찾지 못했습니다.')
      return
    }
    const category = parsed.category && ledgerCategoryOptions.includes(parsed.category) ? parsed.category : ''
    const paymentMethod =
      parsed.paymentMethod && ledgerPaymentMethodOptions.includes(parsed.paymentMethod) ? parsed.paymentMethod : ''
    setForm((current) => ({
      ...current,
      title: parsed.title || current.title,
      amount: parsed.amount || current.amount,
      entryType: parsed.entryType,
      category: category || current.category,
      paymentMethod: paymentMethod || current.paymentMethod || ledgerPaymentMethodOptions[0] || '카드',
      transactionDate: parsed.transactionDate || current.transactionDate,
    }))
    setSmsMessage('')
    setMessage('문자 내용을 기준으로 입력값을 채웠습니다.')
    setSmsText('')
    setIsSmsParserOpen(false)
    setIsEntryDialogOpen(true)
    focusForm()
  }

  function openSmsParser() {
    setSmsMessage('')
    setIsSmsParserOpen(true)
  }

  function parsedCapture(item: CapturedNotification) {
    // Same parser the manual paste dialog uses, fed the notification's
    // title and body together — card apps split "승인" and the amount
    // across the two often enough that either alone loses information.
    return parseSmsText(`${item.title}\n${item.text}`)
  }

  function dropCaptures(ids: string[]) {
    setCapturedItems((current) => {
      const next = current.filter((item) => !ids.includes(item.id))
      saveCaptureQueue(next)
      return next
    })
    setSelectedCaptureIds((current) => current.filter((id) => !ids.includes(id)))
  }

  function dropCapture(id: string) {
    dropCaptures([id])
  }

  // Ticks are per visit: closing the dialog (any way) clears them, so
  // reopening always starts with nothing selected.
  function closeCaptureDialog() {
    setIsCaptureDialogOpen(false)
    setSelectedCaptureIds([])
  }

  function toggleCaptureSelection(id: string) {
    setSelectedCaptureIds((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]))
  }

  // Only the ticked items still waiting in the queue, oldest first.
  const selectedCaptures = capturedItems.filter((item) => selectedCaptureIds.includes(item.id))
  const selectedCaptureType = (() => {
    const firstId = selectedCaptureIds.find((id) => capturedItems.some((item) => item.id === id))
    const first = capturedItems.find((item) => item.id === firstId)
    return first ? parsedCapture(first).entryType : null
  })()
  const selectedCaptureTotal = selectedCaptures.reduce((sum, item) => sum + parsedCapture(item).amount, 0)

  /** Opens the normal entry form filled with the ticked payments added together. */
  function mergeSelectedCaptures() {
    const parsedItems = selectedCaptures.map((item) => ({ item, parsed: parsedCapture(item) }))
    if (parsedItems.length === 0) return
    const entryType = parsedItems[0].parsed.entryType
    const total = parsedItems.reduce((sum, entry) => sum + entry.parsed.amount, 0)
    const merchants = parsedItems
      .map((entry) => entry.parsed.title || entry.item.title)
      .filter((value, index, all) => value && all.indexOf(value) === index)
    const title =
      merchants.length === 0 ? '자동 입력' : merchants.length === 1 ? merchants[0] : `${merchants[0]} 외 ${merchants.length - 1}곳`
    const transactionDate =
      parsedItems
        .map((entry) => entry.parsed.transactionDate)
        .filter(Boolean)
        .sort()
        .pop() || todayKey()
    const category =
      parsedItems.map((entry) => entry.parsed.category).find((value) => value && ledgerCategoryOptions.includes(value)) ||
      (ledgerCategoryOptions.includes('기타') ? '기타' : ledgerCategoryOptions[0] || '기타')
    const paymentMethod =
      parsedItems.map((entry) => entry.parsed.paymentMethod).find((value) => value && ledgerPaymentMethodOptions.includes(value)) ||
      ledgerPaymentMethodOptions[0] ||
      '카드'
    const memo = [
      `자동 입력 ${parsedItems.length}건 합산`,
      ...parsedItems.map((entry) =>
        [entry.parsed.transactionDate, entry.parsed.title || entry.item.title || '가맹점 미상', money(entry.parsed.amount)]
          .filter(Boolean)
          .join(' '),
      ),
    ].join('\n')

    setEditingId(null)
    setForm({
      ...emptyPayload(),
      title,
      amount: total,
      entryType,
      category,
      paymentMethod,
      memberName: familyMemberOptions[0] || '아빠',
      transactionDate,
      memo,
    })
    setInstallmentMonthsText('0')
    setMergeCaptureIds(parsedItems.map((entry) => entry.item.id))
    closeCaptureDialog()
    setSmsMessage('')
    setIsEntryDialogOpen(true)
    focusForm()
  }

  async function approveCapture(item: CapturedNotification) {
    const parsed = parsedCapture(item)
    if (!parsed.amount) {
      setMessage('금액을 읽지 못해 저장할 수 없습니다. 수정을 눌러 직접 입력해 주세요.')
      return
    }
    setLoading(true)
    try {
      await createLedgerEntry({
        title: parsed.title || '자동 입력',
        amount: parsed.amount,
        entryType: parsed.entryType,
        category: parsed.category && ledgerCategoryOptions.includes(parsed.category) ? parsed.category : ledgerCategoryOptions.includes('기타') ? '기타' : ledgerCategoryOptions[0] || '기타',
        paymentMethod:
          parsed.paymentMethod && ledgerPaymentMethodOptions.includes(parsed.paymentMethod)
            ? parsed.paymentMethod
            : ledgerPaymentMethodOptions[0] || '카드',
        transactionDate: parsed.transactionDate || todayKey(),
        memberName: familyMemberOptions[0] || '아빠',
        memo: null,
        installmentMonths: 0,
      })
      dropCapture(item.id)
      await reloadLedger()
      setMessage('자동 입력 내역을 저장했습니다.')
    } catch (error) {
      setMessage(apiActionMessage(error, '저장에 실패했습니다.'))
    } finally {
      setLoading(false)
    }
  }

  /** Hands the captured message to the normal entry form for editing. */
  function editCapture(item: CapturedNotification) {
    setSmsText(`${item.title}\n${item.text}`)
    dropCapture(item.id)
    closeCaptureDialog()
    setSmsMessage('')
    setIsSmsParserOpen(true)
  }

  function openFilterDialog() {
    setFilterDraft(ledgerFilter)
    setIsFilterDialogOpen(true)
  }

  function closeFilterDialog() {
    setIsFilterDialogOpen(false)
  }

  function resetLedgerFilter() {
    setFilterDraft(emptyLedgerFilter())
  }

  function applyLedgerFilter() {
    setLedgerFilter({ ...filterDraft, title: filterDraft.title.trim(), memo: filterDraft.memo.trim() })
    setIsFilterDialogOpen(false)
  }

  return (
    <>
      <section className="fp-ledger content-grid">
        {loading ? <div className="fp-loading-blocker">처리 중</div> : null}

        <article className="panel wide fp-ledger-panel" ref={ledgerTopRef}>
          <header className="panel-header fp-ledger-section-header">
            <h2>가계부 조회</h2>
            <div className="fp-ledger-header-actions">
              <button type="button" className="fp-ledger-statistics-button" onClick={openStatistics}>통계</button>
              <button type="button" className="fp-ledger-input-jump" onClick={startCreateEntry}>입력</button>
            </div>
          </header>

          <section className="filter-panel fp-ledger-filter">
            <div className={`fp-ledger-query-row ${queryMode === 'period' ? 'period-mode' : 'month-mode'}`}>
              <div className="fp-ledger-query-tabs" role="tablist" aria-label="가계부 조회 방식">
                <button className={queryMode === 'month' ? 'active' : ''} type="button" onClick={() => setQueryMode('month')}>월별</button>
                <button className={queryMode === 'period' ? 'active' : ''} type="button" onClick={() => setQueryMode('period')}>기간별</button>
              </div>
              {queryMode === 'month' ? (
                <DatePickerField
                  className="fp-ledger-month-picker"
                  displayValue={formatMonthLabel(monthValue)}
                  label="조회 월"
                  mode="month"
                  showCalendarIcon
                  value={monthValue}
                  onChange={setMonthValue}
                />
              ) : (
                <div className="fp-ledger-period-fields">
                  <DatePickerField label="시작일" value={periodStart} onChange={setPeriodStart} />
                  <DatePickerField label="종료일" value={periodEnd} onChange={setPeriodEnd} />
                </div>
              )}
            </div>
          </section>

          <div className="fp-ledger-utility-actions">
            {isNotificationCaptureSupported() ? (
              <button
                type="button"
                className={`fp-ledger-capture-button${capturedItems.length ? ' has-pending' : ''}`}
                onClick={() => setIsCaptureDialogOpen(true)}
              >
                자동 입력{capturedItems.length ? ` ${capturedItems.length}건` : ''}
              </button>
            ) : null}
            <button type="button" className="fp-ledger-paste-button" onClick={openSmsParser}>카드 붙여넣기</button>
            <button type="button" className="fp-ledger-condition-button" onClick={openFilterDialog}>
              조건 조회{hasLedgerFilter ? ' 적용됨' : ''}
            </button>
          </div>

          <div className="ledger-summary" aria-label="가계부 요약">
            <article className="metric coral">
              <span>총 지출</span>
              <strong>{money(visibleSummary.expense)}</strong>
            </article>
            <article className="metric green">
              <span>총 수입</span>
              <strong>{money(visibleSummary.income)}</strong>
            </article>
            <article className={`metric ${visibleSummary.total < 0 ? 'coral' : 'blue'}`}>
              <span>합계</span>
              <strong>{money(visibleSummary.total)}</strong>
            </article>
          </div>

          <ToastMessage message={message} onClose={() => setMessage('')} />

          <section className="daily-ledger api-ledger-list-host" aria-label="가계부 내역">
            {groupedEntries.length ? groupedEntries.map((group) => (
              <section className="api-ledger-day" key={group.date}>
                <header>
                  <strong>{formatDisplayDate(group.date)}</strong>
                  <span className={dailyTotal(group.items) > 0 ? 'income' : dailyTotal(group.items) < 0 ? 'expense' : ''}>{signedTotalMoney(dailyTotal(group.items))}</span>
                </header>
                {group.items.map((item) => (
                  <button type="button" className="ledger-row api-ledger-row" key={item.id} onClick={() => openLedgerDetail(item)}>
                    <div className="ledger-row-main">
                      <div className="ledger-row-title">
                        <strong className="fp-ellipsis" title={item.title}>{item.title}</strong>
                        {item.memo?.trim() ? <span className="ledger-row-memo">{item.memo.trim()}</span> : null}
                      </div>
                      <span>{item.category || '-'} · {item.memberName || '-'} · {item.paymentMethod || '-'}</span>
                    </div>
                    <b className={item.entryType}>{signedMoney(item)}</b>
                  </button>
                ))}
              </section>
            )) : <p className="fp-empty-text">해당 기간의 가계부 내역이 없습니다.</p>}
          </section>
          <div className="fp-ledger-list-end" ref={ledgerListEndRef} aria-hidden="true" />
        </article>

        {!isQuickNavKeyboardOpen && !isEntryDialogOpen && !(selectedEntry && detailMode === 'edit') ? <nav
          className={`fp-ledger-scroll-nav${isQuickNavOpen ? ' open' : ''}${quickNavPosition ? ' positioned' : ''}${isQuickNavDragging ? ' dragging' : ''}`}
          style={quickNavStyle}
          ref={quickNavRef}
          aria-label="가계부 빠른 이동"
        >
          {isQuickNavOpen ? (
            <div className="fp-ledger-scroll-menu">
              <button type="button" aria-label="위로 이동" onClick={scrollLedgerTop}>
                <HiChevronDown className="fp-ledger-scroll-chevron up" aria-hidden="true" />
              </button>
              <button type="button" aria-label="아래로 이동" onClick={scrollLedgerListEnd}>
                <HiChevronDown className="fp-ledger-scroll-chevron" aria-hidden="true" />
              </button>
              <button type="button" className="fp-ledger-scroll-label" onClick={startCreateEntry}>입력</button>
              <button type="button" className="fp-ledger-calculator-button" aria-label="계산기 열기" onClick={() => openCalculator()}>
                <HiOutlineCalculator aria-hidden="true" />
              </button>
            </div>
          ) : null}
          <button
            type="button"
            className="fp-ledger-scroll-toggle"
            aria-label={isQuickNavOpen ? '빠른 이동 접기' : '빠른 이동 열기'}
            aria-expanded={isQuickNavOpen}
            onPointerDown={startQuickNavDrag}
            onPointerMove={moveQuickNav}
            onPointerUp={stopQuickNavDrag}
            onPointerCancel={stopQuickNavDrag}
            onClick={() => {
              if (suppressQuickNavClickRef.current) {
                suppressQuickNavClickRef.current = false
                return
              }
              setIsQuickNavOpen((value) => !value)
            }}
          >
            {isQuickNavOpen ? '-' : '+'}
          </button>
        </nav> : null}
      </section>

      {isEntryDialogOpen ? (
        <div className="patch-ledger-detail-backdrop fp-ledger-entry-backdrop" role="presentation" onClick={closeEntryDialog}>
          <form
            className="patch-ledger-detail-dialog ledger-form fp-ledger-entry-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fp-ledger-entry-title"
            onClick={(event) => event.stopPropagation()}
            onSubmit={requestSave}
          >
            <header className="fp-ledger-entry-header">
              <h2 id="fp-ledger-entry-title">{editingId ? '가계부 수정' : '가계부 입력'}</h2>
              <div className="fp-ledger-entry-header-actions">
                <button type="button" className="fp-ledger-entry-calculator-button" aria-label="계산기 열기" onClick={() => openCalculator('entry')}>
                  <HiOutlineCalculator aria-hidden="true" />
                </button>
                <button type="button" className="dialog-close" aria-label="닫기" onClick={closeEntryDialog}>
                  <HiOutlineX aria-hidden="true" />
                </button>
              </div>
            </header>

            <div className="ledger-form-grid">
              <label className="span-2">
                <span>내용 <em className="fp-required-mark">*</em></span>
                <input ref={titleInputRef} value={form.title} onChange={(event) => setForm((value) => ({ ...value, title: event.target.value }))} />
              </label>
              <label>
                <span>금액 <em className="fp-required-mark">*</em></span>
                <input
                  inputMode="numeric"
                  value={formatNumberInput(form.amount)}
                  onChange={(event) => setForm((value) => ({ ...value, amount: normalizeAmount(event.target.value) }))}
                />
              </label>
              {!editingId && form.entryType === 'expense' ? (
                <label className="fp-ledger-installment-field">
                  <span>할부 개월</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={2}
                    value={installmentMonthsText}
                    onChange={(event) => {
                      const digits = event.target.value.replace(/\D/g, '').slice(0, 2)
                      const months = digits ? Math.min(60, Number(digits)) : 0
                      setInstallmentMonthsText(digits ? String(months) : '')
                      setForm((value) => ({ ...value, installmentMonths: months }))
                    }}
                  />
                  <small>{(form.installmentMonths ?? 0) > 1 ? `${form.installmentMonths}개월로 월별 분할 등록됩니다.` : '0개월은 일시불로 등록됩니다.'}</small>
                </label>
              ) : null}
              <DatePickerField
                className="fp-ledger-form-date"
                label="날짜"
                required
                value={form.transactionDate}
                onChange={(value) => setForm((current) => ({ ...current, transactionDate: value }))}
              />
              <LedgerCustomSelect
                label="구분"
                options={ledgerEntryTypeOptions}
                value={form.entryType}
                onChange={(value) => {
                  if (value !== 'expense') setInstallmentMonthsText('0')
                  setForm((current) => ({
                    ...current,
                    entryType: value as LedgerPayload['entryType'],
                    installmentMonths: value === 'expense' ? current.installmentMonths : 0,
                  }))
                }}
              />
              <LedgerCustomSelect
                label="카테고리"
                options={ledgerCategoryOptions.map((item) => ({ label: item, value: item }))}
                value={form.category || ''}
                onChange={(value) => setForm((current) => ({ ...current, category: value || null }))}
              />
              <LedgerCustomSelect
                label="결제수단"
                options={ledgerPaymentMethodOptions.map((item) => ({ label: item, value: item }))}
                value={form.paymentMethod || ''}
                onChange={(value) => setForm((current) => ({ ...current, paymentMethod: value || null }))}
              />
              <LedgerCustomSelect
                label="사용자"
                options={familyMemberOptions.map((item) => ({ label: item, value: item }))}
                value={form.memberName || ''}
                onChange={(value) => setForm((current) => ({ ...current, memberName: value || null }))}
              />
              <label className="span-2">
                <span>메모</span>
                <textarea value={form.memo || ''} onChange={(event) => setForm((value) => ({ ...value, memo: event.target.value }))} />
              </label>
            </div>

            <div className="ledger-detail-actions fp-dialog-action-footer">
              <button type="button" className="edit-button muted" disabled={isLedgerActionLoading} onClick={closeEntryDialog}>취소</button>
              <button
                className={`edit-button${isLedgerActionLoading ? ' fp-button-loading' : ''}`}
                type="submit"
                disabled={isLedgerActionLoading}
              >
                {isLedgerActionLoading ? '처리 중' : '저장'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <LedgerStatisticsDialog
        initialMonth={queryMode === 'month' ? monthValue : currentMonth}
        isOpen={isStatisticsOpen}
        onClose={() => setIsStatisticsOpen(false)}
      />

      {isCalculatorOpen ? (
        <div className="patch-ledger-detail-backdrop fp-ledger-calculator-backdrop" role="presentation" onClick={closeCalculator}>
          <section
            className="patch-ledger-detail-dialog fp-ledger-calculator-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fp-ledger-calculator-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button type="button" className="dialog-close" aria-label="닫기" onClick={closeCalculator}>
              <HiOutlineX aria-hidden="true" />
            </button>
            <h2 id="fp-ledger-calculator-title">계산기</h2>
            <output className="fp-ledger-calculator-display" aria-live="polite">
              {calculatorOperator && calculatorStoredValue !== null ? (
                <span className="fp-ledger-calculator-expression">{formatCalculatorDisplay(formatCalculatorValue(calculatorStoredValue))} {calculatorOperator}</span>
              ) : null}
              <span>{formatCalculatorDisplay(calculatorDisplay)}</span>
            </output>
            <div className="fp-ledger-calculator-keypad" aria-label="계산기 버튼">
              <button type="button" className="utility" onClick={resetCalculator}>C</button>
              <button type="button" className="utility" onClick={toggleCalculatorSign}>±</button>
              <button type="button" className="utility" onClick={applyCalculatorPercent}>%</button>
              <button type="button" className={`operator${calculatorOperator === '÷' ? ' active' : ''}`} aria-pressed={calculatorOperator === '÷'} onClick={() => inputCalculatorOperator('÷')}>÷</button>
              {['7', '8', '9'].map((digit) => <button key={digit} type="button" onClick={() => inputCalculatorDigit(digit)}>{digit}</button>)}
              <button type="button" className={`operator${calculatorOperator === '×' ? ' active' : ''}`} aria-pressed={calculatorOperator === '×'} onClick={() => inputCalculatorOperator('×')}>×</button>
              {['4', '5', '6'].map((digit) => <button key={digit} type="button" onClick={() => inputCalculatorDigit(digit)}>{digit}</button>)}
              <button type="button" className={`operator${calculatorOperator === '-' ? ' active' : ''}`} aria-pressed={calculatorOperator === '-'} onClick={() => inputCalculatorOperator('-')}>−</button>
              {['1', '2', '3'].map((digit) => <button key={digit} type="button" onClick={() => inputCalculatorDigit(digit)}>{digit}</button>)}
              <button type="button" className={`operator${calculatorOperator === '+' ? ' active' : ''}`} aria-pressed={calculatorOperator === '+'} onClick={() => inputCalculatorOperator('+')}>+</button>
              <button type="button" onClick={() => inputCalculatorDigit('0')}>0</button>
              <button type="button" onClick={inputCalculatorDecimal}>.</button>
              <button type="button" className="utility fp-ledger-calculator-backspace" aria-label="마지막 숫자 지우기" onClick={deleteCalculatorDigit}>⌫</button>
              <button type="button" className="equals" onClick={resolveCalculator}>=</button>
            </div>
            <button type="button" className="fp-button fp-button-primary fp-ledger-calculator-apply" onClick={applyCalculatorResult}>입력</button>
          </section>
        </div>
      ) : null}

      {selectedEntry ? (
        <div className={`patch-ledger-detail-backdrop${detailMode === 'edit' ? ' fp-ledger-detail-edit-backdrop' : ''}`} role="presentation" onClick={closeLedgerDetail}>
          {detailMode === 'edit' ? (
            <form
              className="patch-ledger-detail-dialog ledger-form ledger-detail-edit-dialog"
              role="dialog"
              aria-modal="true"
              onClick={(event) => event.stopPropagation()}
              onSubmit={requestDetailSave}
            >
              <header className="fp-ledger-entry-header">
                <h2>가계부 수정</h2>
                <div className="fp-ledger-entry-header-actions">
                  <button type="button" className="fp-ledger-entry-calculator-button" aria-label="계산기 열기" onClick={() => openCalculator('detail')}>
                    <HiOutlineCalculator aria-hidden="true" />
                  </button>
                  <button type="button" className="dialog-close" aria-label="닫기" onClick={closeLedgerDetail}>
                    <HiOutlineX aria-hidden="true" />
                  </button>
                </div>
              </header>
              <div className="ledger-form-grid ledger-detail-form-grid">
                <label className="span-2">
                  <span>내용 <em className="fp-required-mark">*</em></span>
                  <input value={detailForm.title} onChange={(event) => setDetailForm((value) => ({ ...value, title: event.target.value }))} />
                </label>
                <label>
                  <span>금액 <em className="fp-required-mark">*</em></span>
                  <input
                    inputMode="numeric"
                    value={formatNumberInput(detailForm.amount)}
                    onChange={(event) => setDetailForm((value) => ({ ...value, amount: normalizeAmount(event.target.value) }))}
                  />
                </label>
                <DatePickerField
                  className="fp-ledger-form-date"
                  label="날짜"
                  required
                  value={detailForm.transactionDate}
                  onChange={(value) => setDetailForm((current) => ({ ...current, transactionDate: value }))}
                />
                <LedgerCustomSelect
                  label="구분"
                  options={ledgerEntryTypeOptions}
                  value={detailForm.entryType}
                  onChange={(value) => setDetailForm((current) => ({ ...current, entryType: value as LedgerPayload['entryType'] }))}
                />
                <LedgerCustomSelect
                  label="카테고리"
                  options={ledgerCategoryOptions.map((item) => ({ label: item, value: item }))}
                  value={detailForm.category || ''}
                  onChange={(value) => setDetailForm((current) => ({ ...current, category: value || null }))}
                />
                <LedgerCustomSelect
                  label="결제수단"
                  options={ledgerPaymentMethodOptions.map((item) => ({ label: item, value: item }))}
                  value={detailForm.paymentMethod || ''}
                  onChange={(value) => setDetailForm((current) => ({ ...current, paymentMethod: value || null }))}
                />
                <LedgerCustomSelect
                  label="사용자"
                  options={familyMemberOptions.map((item) => ({ label: item, value: item }))}
                  value={detailForm.memberName || ''}
                  onChange={(value) => setDetailForm((current) => ({ ...current, memberName: value || null }))}
                />
                <label className="span-2">
                  <span>메모</span>
                  <textarea value={detailForm.memo || ''} onChange={(event) => setDetailForm((value) => ({ ...value, memo: event.target.value }))} />
                </label>
              </div>
              <div className="ledger-detail-actions fp-dialog-action-footer">
                <button type="button" className="edit-button muted" onClick={() => setDetailMode('view')}>취소</button>
                <button type="submit" className={`edit-button${isLedgerActionLoading ? ' fp-button-loading' : ''}`} disabled={isLedgerActionLoading}>
                  {isLedgerActionLoading ? '처리 중' : '저장'}
                </button>
              </div>
            </form>
          ) : (
            <section className="patch-ledger-detail-dialog" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
              <button type="button" className="dialog-close" aria-label="닫기" onClick={closeLedgerDetail}>
                <HiOutlineX aria-hidden="true" />
              </button>
              <span className="ledger-detail-chip">{selectedEntry.entryType === 'income' ? '수입' : '지출'}</span>
              <h2>{selectedEntry.title || '내역 없음'}</h2>
              <strong className={`ledger-detail-amount ${selectedEntry.entryType}`}>{signedMoney(selectedEntry)}</strong>
              <dl>
                <div><dt>거래일</dt><dd>{selectedEntry.transactionDate.replace(/-/g, '.')}</dd></div>
                <div><dt>카테고리</dt><dd>{selectedEntry.category || '-'}</dd></div>
                <div><dt>결제수단</dt><dd>{selectedEntry.paymentMethod || '-'}</dd></div>
                <div><dt>사용자</dt><dd>{selectedEntry.memberName || '-'}</dd></div>
              </dl>
              <p>{selectedEntry.memo || '메모가 없습니다.'}</p>
              <div className="ledger-detail-actions">
                <button type="button" className="edit-button" onClick={startDetailEdit}>수정</button>
                <button type="button" className="danger-button" onClick={() => requestDelete(selectedEntry)}>삭제</button>
              </div>
            </section>
          )}
        </div>
      ) : null}

      {confirmAction === 'save' ? (
        <ConfirmDialog
          title={editingId ? '수정' : '저장'}
          body={editingId ? '가계부 내역을 수정하시겠습니까?' : '가계부 내역을 저장하시겠습니까?'}
          confirmLabel={editingId ? '수정' : '저장'}
          busy={isLedgerActionLoading}
          onCancel={() => setConfirmAction(null)}
          onConfirm={confirmSave}
        />
      ) : null}
      {confirmAction === 'detail-save' ? (
        <ConfirmDialog
          title="수정"
          body="가계부 내역을 수정하시겠습니까?"
          confirmLabel="수정"
          busy={isLedgerActionLoading}
          onCancel={() => setConfirmAction(null)}
          onConfirm={confirmDetailSave}
        />
      ) : null}
      {confirmAction === 'delete' && pendingDelete ? (
        <ConfirmDialog
          danger
          title="삭제"
          body="가계부 내역을 삭제하시겠습니까?"
          confirmLabel="삭제"
          busy={isLedgerActionLoading}
          onCancel={() => {
            setPendingDelete(null)
            setConfirmAction(null)
          }}
          onConfirm={confirmDelete}
        />
      ) : null}
      {isCaptureDialogOpen ? (
        <div className="fp-ledger-autofill-backdrop" role="presentation" onClick={closeCaptureDialog}>
          <section
            className="fp-ledger-autofill-dialog fp-ledger-capture-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fp-ledger-capture-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header>
              <h2 id="fp-ledger-capture-title">자동 입력</h2>
              <button type="button" aria-label="닫기" onClick={closeCaptureDialog}>
                <HiOutlineX aria-hidden="true" />
              </button>
            </header>
            {!captureEnabled ? (
              <div className="fp-ledger-capture-setup">
                <p>
                  카드 결제 알림을 자동으로 읽으려면 <strong>알림 접근 권한</strong>이 필요합니다.
                  설정에서 이 앱을 켜 주세요.
                </p>
                <button
                  className="fp-button fp-button-primary"
                  type="button"
                  onClick={() => void openNotificationCaptureSettings()}
                >
                  설정 열기
                </button>
              </div>
            ) : null}
            {capturedItems.length === 0 ? (
              <p className="fp-ledger-autofill-help">
                {captureEnabled
                  ? '아직 읽어온 결제 알림이 없습니다. 카드 결제 알림이 오면 여기에 쌓입니다.'
                  : '권한을 켜면 카드 결제 알림이 여기에 쌓입니다.'}
              </p>
            ) : (
              <ul className="fp-ledger-capture-list">
                {[...capturedItems].reverse().map((item) => {
                  const parsed = parsedCapture(item)
                  const isSelected = selectedCaptureIds.includes(item.id)
                  // A sum only makes sense within one direction: once an
                  // expense is ticked, incomes can't be added to it.
                  const typeMismatch = selectedCaptureType !== null && !isSelected && parsed.entryType !== selectedCaptureType
                  return (
                    <li key={item.id} className="fp-ledger-capture-row">
                      <div className="fp-ledger-capture-row-main">
                        <label className="fp-ledger-capture-check">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            disabled={typeMismatch}
                            aria-label={`${parsed.title || item.title || '가맹점 미상'} ${money(parsed.amount || 0)} 합산 선택`}
                            onChange={() => toggleCaptureSelection(item.id)}
                          />
                        </label>
                        <strong>{parsed.title || item.title || '가맹점 미상'}</strong>
                        <b className={parsed.entryType === 'income' ? 'income' : 'expense'}>
                          {parsed.entryType === 'income' ? '+' : '-'}
                          {money(parsed.amount || 0)}
                        </b>
                      </div>
                      <span className="fp-ledger-capture-row-meta">
                        {[parsed.transactionDate, parsed.category, parsed.paymentMethod].filter(Boolean).join(' · ')}
                      </span>
                      {captureSourceText(item, parsed.title) ? (
                        <p className="fp-ledger-capture-row-source">{captureSourceText(item, parsed.title)}</p>
                      ) : null}
                      <div className="fp-ledger-capture-row-actions">
                        <button type="button" className="fp-button fp-button-primary" onClick={() => void approveCapture(item)}>
                          저장
                        </button>
                        <button type="button" className="fp-button fp-button-muted" onClick={() => editCapture(item)}>
                          수정
                        </button>
                        <button type="button" className="fp-button fp-button-muted danger" onClick={() => dropCapture(item.id)}>
                          삭제
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {selectedCaptures.length > 0 ? (
              <div className="fp-ledger-capture-merge">
                <div className="fp-ledger-capture-merge-summary">
                  <span>{selectedCaptures.length}건 선택</span>
                  <b className={selectedCaptureType === 'income' ? 'income' : 'expense'}>
                    합계 {selectedCaptureType === 'income' ? '+' : '-'}
                    {money(selectedCaptureTotal)}
                  </b>
                </div>
                <button type="button" className="fp-button fp-button-primary" onClick={mergeSelectedCaptures}>
                  합산해서 입력
                </button>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
      {isSmsParserOpen ? (
        <div className="fp-ledger-autofill-backdrop" role="presentation" onClick={() => setIsSmsParserOpen(false)}>
          <section
            className="fp-ledger-autofill-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fp-ledger-autofill-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header>
              <h2 id="fp-ledger-autofill-title">카드 붙여넣기</h2>
              <button type="button" aria-label="닫기" onClick={() => setIsSmsParserOpen(false)}>
                <HiOutlineX aria-hidden="true" />
              </button>
            </header>
            <p className="fp-ledger-autofill-help">카드 문자나 앱 알림 내용을 붙여넣으면 금액과 가맹점 후보를 추출합니다.</p>
            <textarea
              aria-label="카드 문자 또는 앱 알림 내용"
              value={smsText}
              onChange={(event) => {
                setSmsText(event.target.value)
                setSmsMessage('')
              }}
              autoFocus
            />
            {smsMessage ? <p className="fp-ledger-autofill-message">{smsMessage}</p> : null}
            <div className="fp-ledger-autofill-actions">
              <button className="fp-button fp-button-muted" type="button" onClick={() => setIsSmsParserOpen(false)}>취소</button>
              <button className="fp-button fp-button-primary" type="button" onClick={autofillFromSms}>자동 입력</button>
            </div>
          </section>
        </div>
      ) : null}
      {isFilterDialogOpen ? (
        <div className="patch-ledger-detail-backdrop fp-ledger-filter-backdrop" role="presentation" onClick={closeFilterDialog}>
          <section
            className="patch-ledger-detail-dialog ledger-form fp-ledger-filter-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fp-ledger-filter-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button type="button" className="dialog-close" aria-label="닫기" onClick={closeFilterDialog}>
              <HiOutlineX aria-hidden="true" />
            </button>
            <h2 id="fp-ledger-filter-title">조건 조회</h2>
            <div className="ledger-form-grid fp-ledger-filter-form-grid">
              <LedgerCustomSelect
                label="구분"
                options={[{ label: '전체', value: '' }, ...ledgerEntryTypeOptions]}
                value={filterDraft.entryType}
                onChange={(value) => setFilterDraft((current) => ({ ...current, entryType: value }))}
              />
              <LedgerCustomSelect
                label="카테고리"
                options={[{ label: '전체', value: '' }, ...ledgerCategoryOptions.map((item) => ({ label: item, value: item }))]}
                value={filterDraft.category}
                onChange={(value) => setFilterDraft((current) => ({ ...current, category: value }))}
              />
              <LedgerCustomSelect
                label="결제수단"
                options={[{ label: '전체', value: '' }, ...ledgerPaymentMethodOptions.map((item) => ({ label: item, value: item }))]}
                value={filterDraft.paymentMethod}
                onChange={(value) => setFilterDraft((current) => ({ ...current, paymentMethod: value }))}
              />
              <LedgerCustomSelect
                label="사용자"
                options={[{ label: '전체', value: '' }, ...familyMemberOptions.map((item) => ({ label: item, value: item }))]}
                value={filterDraft.memberName}
                onChange={(value) => setFilterDraft((current) => ({ ...current, memberName: value }))}
              />
              <label>
                <span>최소 금액</span>
                <input
                  inputMode="numeric"
                  value={filterDraft.amountMin ? Number(filterDraft.amountMin).toLocaleString('ko-KR') : ''}
                  placeholder="0"
                  onChange={(event) => setFilterDraft((current) => ({ ...current, amountMin: event.target.value.replace(/\D/g, '') }))}
                />
              </label>
              <label>
                <span>최대 금액</span>
                <input
                  inputMode="numeric"
                  value={filterDraft.amountMax ? Number(filterDraft.amountMax).toLocaleString('ko-KR') : ''}
                  placeholder="제한 없음"
                  onChange={(event) => setFilterDraft((current) => ({ ...current, amountMax: event.target.value.replace(/\D/g, '') }))}
                />
              </label>
              <label className="span-2">
                <span>내용</span>
                <input
                  value={filterDraft.title}
                  maxLength={100}
                  placeholder="내용 검색"
                  onChange={(event) => setFilterDraft((current) => ({ ...current, title: event.target.value }))}
                />
              </label>
              <label className="span-2">
                <span>메모</span>
                <input
                  value={filterDraft.memo}
                  maxLength={100}
                  placeholder="메모 검색"
                  onChange={(event) => setFilterDraft((current) => ({ ...current, memo: event.target.value }))}
                />
              </label>
            </div>
            <div className="ledger-detail-actions fp-ledger-filter-actions">
              <button type="button" className="edit-button muted" onClick={resetLedgerFilter}>초기화</button>
              <button type="button" className="edit-button" onClick={applyLedgerFilter}>조회</button>
            </div>
          </section>
        </div>
      ) : null}
    </>
  )
}
