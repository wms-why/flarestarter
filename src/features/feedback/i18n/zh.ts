import type { Dict } from './en'

export const zh: Dict = {
  feedback: {
    title: '反馈',
    subtitle: '告诉我们接下来该做什么——每一条我们都会看。',
    formTitle: '新建反馈',
    titleLabel: '标题',
    bodyLabel: '详情',
    optional: '可选',
    submit: '提交',
    submitted: '收到，谢谢！',
    limitReached: '你有 {n} 条待处理反馈——等我们消化完再提新的吧。',
    errTitle: '标题必填（最多 {max} 字）。',
    errBody: '详情过长（最多 {max} 字）。',
    mineTitle: '我的反馈',
    empty: '还没有反馈——在上方提交第一条吧。',
    deleteBtn: '删除',
    deleteConfirm: '删除这条反馈？',
    deleted: '已删除。',
    deleteFailed: '只有「待处理」状态的反馈可以删除。',
    replyLabel: '来自团队的回复',
    status: { open: '待处理', planned: '已排期', shipped: '已上线', closed: '已关闭' },
  },
}
