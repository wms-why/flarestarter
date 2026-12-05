import type { Widen } from '@/features/i18n/widen'

export const en = {
  feedback: {
    title: 'Feedback',
    subtitle: 'Tell us what to build next — we read everything.',
    formTitle: 'New feedback',
    titleLabel: 'Title',
    bodyLabel: 'Details',
    optional: 'optional',
    submit: 'Submit',
    submitted: 'Thanks — received.',
    limitReached: 'You have {n} open items — let us catch up before filing more.',
    errTitle: 'Title is required (max {max} characters).',
    errBody: 'Details too long (max {max} characters).',
    mineTitle: 'My feedback',
    empty: 'Nothing yet — file your first feedback above.',
    deleteBtn: 'Delete',
    deleteConfirm: 'Delete this feedback?',
    deleted: 'Feedback deleted.',
    deleteFailed: 'Only open feedback can be deleted.',
    replyLabel: 'Reply from the team',
    status: { open: 'Open', planned: 'Planned', shipped: 'Shipped', closed: 'Closed' },
  },
} as const

export type Dict = Widen<typeof en>
