"use client";

import { useState, useEffect } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  UserPlus,
  Search,
  RefreshCw,
  MoreHorizontal,
  Pencil,
  KeyRound,
  Ban,
  Trash2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";

/**
 * 用户与权限管理（真实数据 + 真实增删改接口）。
 * 唯一使用方为 /users 页面（该页面由 middleware 做 admin 门禁）。
 */
interface User {
  id: string;
  email: string;
  display_name: string;
  role: "admin" | "member" | "viewer" | "support" | "compliance" | "quality_admin";
  status: "active" | "disabled";
  team_id: string | null;
  team_name?: string;
  created_at: string;
  last_login_at?: string;
}

const ROLE_LABELS: Record<string, string> = {
  admin: "管理员",
  member: "成员",
  viewer: "查看者",
  support: "客服",
  compliance: "合规",
  quality_admin: "质量管理员",
};

const ROLE_VARIANTS: Record<string, string> = {
  admin: "bg-red-500/20 text-red-400 border-red-500/30",
  member: "bg-blue-500/20 text-blue-400 border-blue-500/30",
  viewer: "bg-slate-500/20 text-slate-400 border-slate-500/30",
  support: "bg-emerald-500/20 text-emerald-400 border-emerald-500/30",
  compliance: "bg-amber-500/20 text-amber-400 border-amber-500/30",
  quality_admin: "bg-purple-500/20 text-purple-400 border-purple-500/30",
};

export default function UserManagement() {
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [keyword, setKeyword] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const pageSize = 20;

  const [createOpen, setCreateOpen] = useState(false);
  const [editUser, setEditUser] = useState<User | null>(null);
  const [resetPwdUser, setResetPwdUser] = useState<User | null>(null);
  const [newPwd, setNewPwd] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // 新建表单
  const [form, setForm] = useState({
    email: "",
    display_name: "",
    role: "viewer" as "admin" | "member" | "viewer" | "support" | "compliance" | "quality_admin",
    team_id: "",
    password: "",
    auto_generate: true,
  });

  const loadUsers = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        page_size: String(pageSize),
      });
      if (keyword) params.set("keyword", keyword);
      if (roleFilter !== "all") params.set("role", roleFilter);
      if (statusFilter !== "all") params.set("status", statusFilter);

      const res = await fetch(`/api/v1/users?${params}`);
      const data = await res.json();
      if (data.code === 0) {
        setUsers(data.data.list || []);
        setTotal(data.data.total || 0);
      } else {
        toast.error(data.msg || "加载失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUsers();
  }, [page, keyword, roleFilter, statusFilter]);

  const handleCreate = async () => {
    if (!form.email || !form.display_name) {
      toast.error("邮箱和姓名不能为空");
      return;
    }
    if (!form.auto_generate && !form.password) {
      toast.error("请输入初始密码");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: form.email,
          display_name: form.display_name,
          role: form.role,
          team_id: form.team_id || undefined,
          password: form.auto_generate ? undefined : form.password,
        }),
      });
      const data = await res.json();
      if (data.code === 0) {
        toast.success("用户创建成功" + (data.data.generated_password ? `，初始密码：${data.data.generated_password}` : ""));
        setCreateOpen(false);
        setForm({ email: "", display_name: "", role: "viewer", team_id: "", password: "", auto_generate: true });
        loadUsers();
      } else {
        toast.error(data.msg || "创建失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const handleEdit = async (updates: Partial<User>) => {
    if (!editUser) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/v1/users/${editUser.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      });
      const data = await res.json();
      if (data.code === 0) {
        toast.success("更新成功");
        setEditUser(null);
        loadUsers();
      } else {
        toast.error(data.msg || "更新失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPwd = async () => {
    if (!resetPwdUser || !newPwd) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/v1/users/${resetPwdUser.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ new_password: newPwd }),
      });
      const data = await res.json();
      if (data.code === 0) {
        toast.success("密码已重置");
        setResetPwdUser(null);
        setNewPwd("");
      } else {
        toast.error(data.msg || "重置失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const toggleStatus = async (user: User) => {
    const newStatus = user.status === "active" ? "disabled" : "active";
    setEditUser(user);
    await handleEdit({ status: newStatus });
  };

  const totalPages = Math.ceil(total / pageSize);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold text-slate-100">用户管理</h3>
          <p className="text-sm text-slate-400 mt-1">管理平台用户账户、角色与权限</p>
        </div>
        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogTrigger asChild>
            <Button className="bg-blue-500 hover:bg-blue-600">
              <UserPlus className="w-4 h-4 mr-2" />
              新建用户
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>新建用户</DialogTitle>
              <DialogDescription>创建新的平台用户账户</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>邮箱 *</Label>
                <Input
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  placeholder="user@example.com"
                  className="bg-slate-950 border-slate-700"
                />
              </div>
              <div className="space-y-2">
                <Label>姓名 *</Label>
                <Input
                  value={form.display_name}
                  onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                  placeholder="显示名称"
                  className="bg-slate-950 border-slate-700"
                />
              </div>
              <div className="space-y-2">
                <Label>角色</Label>
                <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v as typeof form.role })}>
                  <SelectTrigger className="bg-slate-950 border-slate-700">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">管理员</SelectItem>
                    <SelectItem value="member">成员</SelectItem>
                    <SelectItem value="viewer">查看者</SelectItem>
                    <SelectItem value="support">客服</SelectItem>
                    <SelectItem value="compliance">合规</SelectItem>
                    <SelectItem value="quality_admin">质量管理员</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center justify-between">
                <Label htmlFor="auto-gen">自动生成密码</Label>
                <Switch
                  id="auto-gen"
                  checked={form.auto_generate}
                  onCheckedChange={(v) => setForm({ ...form, auto_generate: v })}
                />
              </div>
              {!form.auto_generate && (
                <div className="space-y-2">
                  <Label>初始密码</Label>
                  <Input
                    type="password"
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                    className="bg-slate-950 border-slate-700"
                  />
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={submitting}>取消</Button>
              <Button onClick={handleCreate} className="bg-blue-500 hover:bg-blue-600" disabled={submitting}>
                {submitting ? "创建中..." : "创建"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      {/* 筛选栏 */}
      <div className="flex gap-3 items-center">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
          <Input
            placeholder="搜索邮箱 / 姓名..."
            value={keyword}
            onChange={(e) => { setKeyword(e.target.value); setPage(1); }}
            className="pl-9 bg-slate-900 border-slate-700"
          />
        </div>
        <Select value={roleFilter} onValueChange={(v) => { setRoleFilter(v); setPage(1); }}>
          <SelectTrigger className="w-32 bg-slate-900 border-slate-700">
            <SelectValue placeholder="全部角色" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部角色</SelectItem>
            <SelectItem value="admin">管理员</SelectItem>
            <SelectItem value="member">成员</SelectItem>
            <SelectItem value="viewer">查看者</SelectItem>
            <SelectItem value="quality_admin">质量管理员</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={(v) => { setStatusFilter(v); setPage(1); }}>
          <SelectTrigger className="w-32 bg-slate-900 border-slate-700">
            <SelectValue placeholder="全部状态" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="active">启用</SelectItem>
            <SelectItem value="disabled">禁用</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="ghost" size="icon" onClick={loadUsers}>
          <RefreshCw className="w-4 h-4" />
        </Button>
      </div>

      {/* 表格 */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-lg overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="border-slate-800 hover:bg-transparent">
              <TableHead className="text-slate-400">姓名</TableHead>
              <TableHead className="text-slate-400">邮箱</TableHead>
              <TableHead className="text-slate-400">角色</TableHead>
              <TableHead className="text-slate-400">状态</TableHead>
              <TableHead className="text-slate-400">最后登录</TableHead>
              <TableHead className="text-right text-slate-400 w-20">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center text-slate-500 py-8">加载中...</TableCell>
              </TableRow>
            ) : users.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center text-slate-500 py-8">暂无用户</TableCell>
              </TableRow>
            ) : (
              users.map((u) => (
                <TableRow key={u.id} className="border-slate-800 hover:bg-slate-800/30">
                  <TableCell className="text-slate-100 font-medium">{u.display_name}</TableCell>
                  <TableCell className="text-slate-400 text-sm">{u.email}</TableCell>
                  <TableCell>
                    <Badge variant="outline" className={ROLE_VARIANTS[u.role] || ""}>
                      {ROLE_LABELS[u.role] || u.role}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {u.status === "active" ? (
                      <Badge variant="outline" className="bg-emerald-500/20 text-emerald-400 border-emerald-500/30">
                        启用
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="bg-slate-500/20 text-slate-400 border-slate-500/30">
                        禁用
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-slate-500 text-sm">
                    {u.last_login_at ? new Date(u.last_login_at).toLocaleString("zh-CN") : "—"}
                  </TableCell>
                  <TableCell className="text-right">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-8 w-8">
                          <MoreHorizontal className="w-4 h-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuLabel>操作</DropdownMenuLabel>
                        <DropdownMenuItem onClick={() => setEditUser(u)}>
                          <Pencil className="w-4 h-4 mr-2" />编辑
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setResetPwdUser(u)}>
                          <KeyRound className="w-4 h-4 mr-2" />重置密码
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onClick={() => toggleStatus(u)}
                          className={u.status === "active" ? "text-amber-400" : "text-emerald-400"}
                        >
                          {u.status === "active" ? (
                            <><Ban className="w-4 h-4 mr-2" />禁用</>
                          ) : (
                            <><Trash2 className="w-4 h-4 mr-2" />启用</>
                          )}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* 分页 */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-slate-500">共 {total} 个用户</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              上一页
            </Button>
            <span className="text-sm text-slate-400 px-3 py-1">
              {page} / {totalPages}
            </span>
            <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>
              下一页
            </Button>
          </div>
        </div>
      )}

      {/* 编辑用户弹窗 */}
      <Dialog open={!!editUser} onOpenChange={(v) => !v && setEditUser(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑用户</DialogTitle>
          </DialogHeader>
          {editUser && (
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>姓名</Label>
                <Input
                  value={editUser.display_name}
                  onChange={(e) => setEditUser({ ...editUser, display_name: e.target.value })}
                  className="bg-slate-950 border-slate-700"
                />
              </div>
              <div className="space-y-2">
                <Label>角色</Label>
                <Select
                  value={editUser.role}
                  onValueChange={(v) => setEditUser({ ...editUser, role: v as typeof editUser.role })}
                >
                  <SelectTrigger className="bg-slate-950 border-slate-700">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">管理员</SelectItem>
                    <SelectItem value="member">成员</SelectItem>
                    <SelectItem value="viewer">查看者</SelectItem>
                    <SelectItem value="support">客服</SelectItem>
                    <SelectItem value="compliance">合规</SelectItem>
                    <SelectItem value="quality_admin">质量管理员</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>状态</Label>
                <Select
                  value={editUser.status}
                  onValueChange={(v) => setEditUser({ ...editUser, status: v as typeof editUser.status })}
                >
                  <SelectTrigger className="bg-slate-950 border-slate-700">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="active">启用</SelectItem>
                    <SelectItem value="disabled">禁用</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditUser(null)} disabled={submitting}>取消</Button>
            <Button
              onClick={() => editUser && handleEdit({
                display_name: editUser.display_name,
                role: editUser.role,
                status: editUser.status,
              })}
              className="bg-blue-500 hover:bg-blue-600"
              disabled={submitting}
            >
              {submitting ? "保存中..." : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 重置密码弹窗 */}
      <Dialog open={!!resetPwdUser} onOpenChange={(v) => !v && setResetPwdUser(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重置密码</DialogTitle>
            <DialogDescription>
              为 {resetPwdUser?.display_name || ""} 设置新密码
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label>新密码</Label>
              <Input
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                placeholder="至少 8 位"
                className="bg-slate-950 border-slate-700"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => { setResetPwdUser(null); setNewPwd(""); }} disabled={submitting}>取消</Button>
            <Button onClick={handleResetPwd} className="bg-blue-500 hover:bg-blue-600" disabled={submitting}>
              {submitting ? "重置中..." : "确认重置"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
