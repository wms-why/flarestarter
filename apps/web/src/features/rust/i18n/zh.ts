import type { Dict } from './en'

export const zh: Dict = {
  rust: {
    title: 'Rust 内核',
    sub: '隧道后面那个常驻 Rust 进程的健康状况、Turso 队列水位与最新任务。',
    version: '版本',
    uptime: '运行时长',
    database: '数据库',
    objectStore: '对象存储',
    queue: '队列',
    pending: '待处理',
    sending: '执行中',
    succeeded: '已成功',
    failed: '已失败',
    recentJobs: '最新任务',
    jobsEmpty: '还没有任务。',
    jobId: '任务',
    kind: '类型',
    status: '状态',
    attempts: '尝试',
    created: '创建于',
    enabled: '已启用',
    disabled: '未启用',
    uptimeSeconds: '{n} 秒',
    unreachableTitle: '无法连接到 Rust 内核',
    unreachableBody: '隧道、进程或共享密钥有问题。下面是分类后的原因 —— 见 /docs/platform/rust-core。',
  },
}
