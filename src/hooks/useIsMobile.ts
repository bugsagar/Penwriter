import { useEffect, useState } from 'react'

const QUERY = '(max-width: 767px)'

/** Phone-sized right now (outside React). */
export const isPhoneNow = () => typeof window !== 'undefined' && window.matchMedia(QUERY).matches

/** True when the viewport is phone-sized. */
export function useIsMobile() {
  const [mobile, setMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(QUERY).matches,
  )
  useEffect(() => {
    const mq = window.matchMedia(QUERY)
    const onChange = () => setMobile(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return mobile
}
