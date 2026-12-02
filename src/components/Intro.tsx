import { useEffect, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { brand } from '../config/brand'

const balloonColours = ['#ff5b36', '#ff4e91', '#ffc928', '#3b82f6', '#22c55e', '#a855f7']
const credit = 'UI Credits: Platinum, hire him, he’s cracked'
const nameStart = credit.indexOf('Platinum')
const creditWords = credit.split(' ').reduce<{ word: string; start: number }[]>((words, word) => [...words, { word, start: words.length ? words.at(-1)!.start + words.at(-1)!.word.length + 1 : 0 }], [])

// When each beat starts, in seconds: the title, a pause, the studio, a pause, the credit, a hold, then out.
const beats = { studio: 2.2, credit: 3.75, leave: 6.5 }

/** One balloon letter: inflates with an elastic pop, then floats on a little string. */
function BalloonLetter({ letter, index, still }: { letter: string; index: number; still: boolean }) {
  const colour = balloonColours[index % balloonColours.length]
  return <motion.span className="intro-balloon" style={{ '--balloon': colour, '--sway': `${index % 2 ? 1 : -1}` } as React.CSSProperties}
    initial={still ? { opacity: 0 } : { opacity: 0, scale: 0.1, y: 90, rotate: index % 2 ? 18 : -18 }}
    animate={still ? { opacity: 1 } : { opacity: 1, scale: [0.1, 1.28, 0.9, 1.06, 1], y: [90, -26, 8, -4, 0], rotate: 0 }}
    transition={still ? { duration: 0.4 } : { duration: 0.95, delay: 0.15 + index * 0.075, ease: [0.2, 0.9, 0.3, 1.25], times: [0, 0.4, 0.65, 0.85, 1] }}>
    <span className="intro-balloon__float" style={{ animationDelay: `${index * -0.37}s` }}>
      <span className="intro-balloon__letter" data-letter={letter}>{letter}</span>
      <svg className="intro-balloon__string" viewBox="0 0 12 46" aria-hidden="true"><path d="M6 0c-5 9 5 15 0 23s5 15 0 23" /></svg>
    </span>
  </motion.span>
}

/** The KodedLabs monogram, assembled from its three strokes. */
function AssembledMark({ still }: { still: boolean }) {
  const pieces = [
    { points: '17,11 90,53 90,378 17,330', from: { x: -160, y: 0, rotate: -40 } },
    { points: '103,180 264,59 326,100 326,400 413,400 413,470 264,470 264,146 103,260', from: { x: 0, y: -180, rotate: 25 } },
    { points: '105,272 162,235 251,310 251,470 199,436 199,355', from: { x: 160, y: 120, rotate: 50 } }
  ]
  return <svg className="intro-mark" viewBox="17 11 396 459" aria-hidden="true">
    {pieces.map((piece, index) => <motion.polygon key={index} points={piece.points}
      initial={still ? { opacity: 0 } : { opacity: 0, ...piece.from }}
      animate={{ opacity: 1, x: 0, y: 0, rotate: 0 }}
      transition={still ? { duration: 0.4 } : { type: 'spring', stiffness: 260, damping: 16, delay: index * 0.12 }} style={{ transformOrigin: 'center', transformBox: 'fill-box' }} />)}
  </svg>
}

/**
 * The opening titles on first load: "Chat Wrapped" in balloon letters, the KodedLabs mark and credit,
 * then the UI credit falling into place letter by letter. A tap, a key or Skip ends it early.
 */
export function Intro({ onDone }: { onDone: () => void }) {
  const still = Boolean(useReducedMotion())
  const [stage, setStage] = useState(0)
  const [leaving, setLeaving] = useState(false)
  // Waits for the balloon font (briefly) so the letters never inflate in a fallback face.
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let live = true
    const go = () => { if (live) setReady(true) }
    const fallback = window.setTimeout(go, 700)
    void document.fonts?.load('400 100px "Bagel Fat One"').then(go, go)
    return () => { live = false; clearTimeout(fallback) }
  }, [])
  useEffect(() => {
    if (!ready) return
    const timers = [
      window.setTimeout(() => setStage(1), beats.studio * 1000),
      window.setTimeout(() => setStage(2), beats.credit * 1000),
      window.setTimeout(() => setLeaving(true), beats.leave * 1000)
    ]
    const skip = (event: KeyboardEvent) => { if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') setLeaving(true) }
    window.addEventListener('keydown', skip)
    document.documentElement.classList.add('intro-open')
    return () => { timers.forEach(clearTimeout); window.removeEventListener('keydown', skip); document.documentElement.classList.remove('intro-open') }
  }, [ready])
  return <AnimatePresence onExitComplete={onDone}>
    {!leaving && <motion.div className="intro" role="dialog" aria-modal="true" aria-label={`${brand.productName}, a ${brand.studio} production`} onClick={() => setLeaving(true)}
      exit={still ? { opacity: 0 } : { clipPath: 'circle(0% at 50% 50%)', opacity: 0.6 }} initial={{ clipPath: 'circle(150% at 50% 50%)' }} transition={{ duration: 0.75, ease: [0.7, 0, 0.3, 1] }}>
      <div className="intro__confetti" aria-hidden="true">{Array.from({ length: 18 }, (_, index) => <i key={index} style={{ '--x': `${(index * 61) % 100}%`, '--d': `${-((index * 0.73) % 4.2).toFixed(2)}s`, '--s': `${3.4 + (index * 0.29) % 1.8}s`, '--c': balloonColours[index % balloonColours.length] } as React.CSSProperties} />)}</div>
      <div className="intro__stack">
        {ready && <h1 className="intro__title" aria-hidden="true">
          <span className="intro__word">{'Chat'.split('').map((letter, index) => <BalloonLetter key={index} letter={letter} index={index} still={still} />)}</span>
          <span className="intro__word">{'Wrapped'.split('').map((letter, index) => <BalloonLetter key={index} letter={letter} index={index + 4} still={still} />)}</span>
        </h1>}
        <div className="intro__studio" aria-hidden="true">
          {stage >= 1 && <>
            <AssembledMark still={still} />
            <motion.span initial={{ opacity: 0, y: 14, letterSpacing: '0.5em' }} animate={{ opacity: 1, y: 0, letterSpacing: '0.16em' }} transition={{ duration: 0.6, delay: still ? 0 : 0.35, ease: [0.2, 0.8, 0.2, 1] }}>A KodedLabs production</motion.span>
          </>}
        </div>
        <p className="intro__credit" aria-hidden="true">
          {/* letters are grouped into words, so a line only ever breaks between words */}
          {stage >= 2 && creditWords.map(({ word, start: offset }) => <span key={offset} className="intro__credit-word">
            {word.split('').map((letter, place) => {
              const index = offset + place
              return <motion.span key={index} className={index >= nameStart && index < nameStart + 8 ? 'intro__name' : undefined}
                initial={still ? { opacity: 0 } : { opacity: 0, y: -140, rotate: (index % 5 - 2) * 14 }}
                animate={{ opacity: 1, y: 0, rotate: 0 }}
                transition={still ? { duration: 0.3 } : { type: 'spring', stiffness: 520, damping: 17, delay: index * 0.028 }}>{letter}</motion.span>
            })}
          </span>)}
        </p>
      </div>
      <button className="intro__skip" onClick={(event) => { event.stopPropagation(); setLeaving(true) }}>Skip intro</button>
    </motion.div>}
  </AnimatePresence>
}
