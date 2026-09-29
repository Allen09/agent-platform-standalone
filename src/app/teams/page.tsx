"use client";

import { useState, useEffect } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CardFooter,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Users, Plus, Pencil, Trash2, Building2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";

interface Team {
  id: string;
  name: string;
  description: string;
  member_count: number;
  is_default: boolean;
  created_at: string;
}

export default function TeamsPage() {
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const [isAdmin, setIsAdmin] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [editTeam, setEditTeam] = useState<Team | null>(null);
  const [deleteTeam, setDeleteTeam] = useState<Team | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [form, setForm] = useState({ name: "", description: "" });

  const loadTeams = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/teams");
      const data = await res.json();
      if (data.code === 0) {
        setTeams(data.data || []);
        // 从 header 判断角色？简单起见，尝试调一下 users 接口看是不是 admin
        const adminRes = await fetch("/api/v1/users?page_size=1");
        setIsAdmin(adminRes.ok);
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
    loadTeams();
  }, []);

  const handleCreate = async () => {
    if (!form.name.trim()) {
      toast.error("团队名称不能为空");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/teams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (data.code === 0) {
        toast.success("团队创建成功");
        setCreateOpen(false);
        setForm({ name: "", description: "" });
        loadTeams();
      } else {
        toast.error(data.msg || "创建失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const handleEdit = async () => {
    if (!editTeam) return;
    if (!editTeam.name.trim()) {
      toast.error("团队名称不能为空");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/v1/teams/${editTeam.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editTeam.name,
          description: editTeam.description,
        }),
      });
      const data = await res.json();
      if (data.code === 0) {
        toast.success("更新成功");
        setEditTeam(null);
        loadTeams();
      } else {
        toast.error(data.msg || "更新失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTeam) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/v1/teams/${deleteTeam.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (data.code === 0) {
        toast.success("已删除");
        setDeleteTeam(null);
        loadTeams();
      } else {
        toast.error(data.msg || "删除失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-slate-100">团队管理</h1>
          <p className="text-sm text-slate-400 mt-1">管理平台团队与成员组织</p>
        </div>
        {isAdmin && (
          <Dialog open={createOpen} onOpenChange={setCreateOpen}>
            <DialogTrigger asChild>
              <Button className="bg-blue-500 hover:bg-blue-600">
                <Plus className="w-4 h-4 mr-2" />
                新建团队
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>新建团队</DialogTitle>
                <DialogDescription>创建一个新的团队</DialogDescription>
              </DialogHeader>
              <div className="space-y-4 py-4">
                <div className="space-y-2">
                  <Label>团队名称 *</Label>
                  <Input
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="例如：AI产品团队"
                    className="bg-slate-950 border-slate-700"
                  />
                </div>
                <div className="space-y-2">
                  <Label>描述</Label>
                  <Textarea
                    value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                    placeholder="团队职责说明..."
                    className="bg-slate-950 border-slate-700 resize-none"
                    rows={3}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={submitting}>取消</Button>
                <Button onClick={handleCreate} className="bg-blue-500 hover:bg-blue-600" disabled={submitting}>
                  {submitting ? "创建中..." : "创建"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>

      {loading ? (
        <div className="text-center text-slate-500 py-16">加载中...</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {teams.map((t) => (
            <Card key={t.id} className="bg-slate-900/50 border-slate-800 hover:border-slate-700 transition-colors">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-blue-500/20 to-violet-500/20 border border-blue-500/30 flex items-center justify-center">
                      <Building2 className="w-5 h-5 text-blue-400" />
                    </div>
                    <div>
                      <CardTitle className="text-base text-slate-100 flex items-center gap-2">
                        {t.name}
                        {t.is_default && (
                          <Badge variant="outline" className="text-xs h-5 px-1.5 bg-amber-500/20 text-amber-400 border-amber-500/30">
                            默认
                          </Badge>
                        )}
                      </CardTitle>
                      <CardDescription className="text-xs mt-0.5">
                        {t.description || "暂无描述"}
                      </CardDescription>
                    </div>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                <div className="flex items-center gap-1 text-sm text-slate-400">
                  <Users className="w-4 h-4" />
                  <span>{t.member_count} 名成员</span>
                </div>
              </CardContent>
              {isAdmin && (
                <CardFooter className="pt-0 flex gap-2 justify-end">
                  <Button variant="ghost" size="sm" onClick={() => setEditTeam(t)}>
                    <Pencil className="w-3.5 h-3.5 mr-1" />编辑
                  </Button>
                  {!t.is_default && (
                    <Button variant="ghost" size="sm" className="text-red-400 hover:text-red-400 hover:bg-red-500/10" onClick={() => setDeleteTeam(t)}>
                      <Trash2 className="w-3.5 h-3.5 mr-1" />删除
                    </Button>
                  )}
                  {t.is_default && (
                    <Button variant="ghost" size="sm" className="text-slate-500 cursor-not-allowed" disabled>
                      <ShieldAlert className="w-3.5 h-3.5 mr-1" />不可删除
                    </Button>
                  )}
                </CardFooter>
              )}
            </Card>
          ))}
        </div>
      )}

      {/* 编辑弹窗 */}
      <Dialog open={!!editTeam} onOpenChange={(v) => !v && setEditTeam(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑团队</DialogTitle>
          </DialogHeader>
          {editTeam && (
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>团队名称</Label>
                <Input
                  value={editTeam.name}
                  onChange={(e) => setEditTeam({ ...editTeam, name: e.target.value })}
                  className="bg-slate-950 border-slate-700"
                />
              </div>
              <div className="space-y-2">
                <Label>描述</Label>
                <Textarea
                  value={editTeam.description}
                  onChange={(e) => setEditTeam({ ...editTeam, description: e.target.value })}
                  className="bg-slate-950 border-slate-700 resize-none"
                  rows={3}
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditTeam(null)} disabled={submitting}>取消</Button>
            <Button onClick={handleEdit} className="bg-blue-500 hover:bg-blue-600" disabled={submitting}>
              {submitting ? "保存中..." : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认弹窗 */}
      <Dialog open={!!deleteTeam} onOpenChange={(v) => !v && setDeleteTeam(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除</DialogTitle>
            <DialogDescription>
              确定要删除团队「{deleteTeam?.name}」吗？此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteTeam(null)} disabled={submitting}>取消</Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={submitting}
            >
              {submitting ? "删除中..." : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
