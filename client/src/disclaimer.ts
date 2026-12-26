import notice from '../DISCLAIMER.md?raw'

// The README links to the same heading and plain-text paragraphs.
export const [noticeTitle, ...noticeParagraphs] = notice.trim().replace(/^# /, '').split(/\r?\n\r?\n/)
