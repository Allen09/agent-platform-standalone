'use client';

import { useState, useEffect, useCallback } from 'react';
import dynamic from 'next/dynamic';
import { useParams, useRouter } from 'next/navigation';
import {
  Save,
  Upload,
  Download,
  ArrowLeft,
  FileText,
  Code,
  Image,
  Clock,
  History,
  Trash2,
  AlertTriangle,
  Check,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Switch } from '@/components/ui/switch';
import { Separator } from '@/components/ui/separator';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast } from 'sonner';
import { apiGet, apiPut } from '@/lib/api';
import type { Skill, SkillVersion } from '@/lib/types';

// 动态加载 Markdown 编辑器（避免 SSR 问题）
const MDEditor = dynamic(
  () => import('@uiw/react-md-editor').then((mod) => mod.default),
  { ssr: false, loading: () => <div className="h-96 bg-muted rounded-md animate-pulse" /> }
);

export default function SkillEditPage() {
  const params = useParams();
  const router = useRouter();
  const skillId = params.id as string;
  const isNew = skillId === 'new';

  const [skill, setSkill] = useState<Skill | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [versions, setVersions] = useState<SkillVersion[]>([]);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('content');

  // Frontmatter 表单状态
  const [frontmatter, setFrontmatter] = useState({
    name: '',
    description: '',
    version: '0.1.0',
    category: 'development',
    tags: '',
    author: '',
  });

  const [content, setContent] = useState('# 新技能\n\n请在此编写技能内容...\n');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const fetchSkill = useCallback(async () => {
    if (isNew) return;
    setLoading(true);
    try {
      const res = await apiGet<Skill>(`/skills/${skillId}`);
      if (res.code === 0) {
        const s = res.data;
        setSkill(s);
        setFrontmatter({
          name: s.name,
          description: s.description,
          version: s.version,
          category: s.category,
          tags: s.tags.join(', '),
          author: s.author,
        });
        setContent(s.content);
      }
    } catch {
      toast.error('加载技能失败');
    } finally {
      setLoading(false);
    }
  }, [skillId, isNew]);

  useEffect(() => {
    fetchSkill();
    // 模拟版本数据
    setVersions([
      { version: frontmatter.version || '0.1.0', changelog: '当前版本', author: frontmatter.author || '你', created_at: new Date().toISOString() },
      { version: '0.0.9', changelog: '初始化技能结构', author: 'system', created_at: '2024-03-20T10:00:00Z' },
    ]);
  }, [fetchSkill, frontmatter.version, frontmatter.author]);

  const validate = () => {
    const newErrors: Record<string, string> = {};
    // name: 小写字母数字连字符，3-50
    const nameRegex = /^[a-z][a-z0-9-]{2,49}$/;
    if (!frontmatter.name) {
      newErrors.name = '名称为必填项';
    } else if (!nameRegex.test(frontmatter.name)) {
      newErrors.name = '名称需为小写字母、数字、连字符，3-50 字符，以字母开头';
    }
    if (!frontmatter.description) {
      newErrors.description = '描述为必填项';
    } else if (frontmatter.description.length < 10 || frontmatter.description.length > 500) {
      newErrors.description = '描述长度需在 10-500 字符之间';
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSave = async (publish = false) => {
    if (!validate()) {
      toast.error('请检查表单错误');
      setActiveTab('settings');
      return;
    }
    setSaving(true);
    try {
      const body = {
        ...frontmatter,
        tags: frontmatter.tags.split(',').map((t) => t.trim()).filter(Boolean),
        content,
        status: publish ? 'published' : 'draft',
      };
      let res;
      if (isNew) {
        // 新建
        res = await fetch('/api/v1/skills', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).then((r) => r.json());
      } else {
        res = await apiPut(`/skills/${skillId}`, body);
      }
      if (res.code === 0) {
        toast.success(publish ? '发布成功' : '保存成功');
        if (isNew) {
          router.push(`/skills/${res.data.id}`);
        } else {
          setSkill({ ...skill!, ...res.data });
        }
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error('保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    toast.error('删除功能暂未实现（演示环境）');
    setDeleteDialogOpen(false);
  };

  const handleExport = () => {
    toast.info('技能导出功能（演示）');
  };

  const handleImport = () => {
    toast.info('技能导入功能（演示）');
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-muted-foreground">加载中...</div>
      </div>
    );
  }

  return (
    <div className="h-[calc(100vh-8rem)] flex flex-col -mx-6 -my-6">
      {/* 顶部工具栏 */}
      <div className="flex items-center justify-between px-6 py-3 border-b bg-background/80 backdrop-blur-sm">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" onClick={() => router.push('/skills')}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold font-mono">
                {isNew ? '新建技能' : frontmatter.name || '未命名'}
              </h2>
              {!isNew && skill && (
                <Badge
                  variant={skill.status === 'published' ? 'default' : 'secondary'}
                  className={
                    skill.status === 'published'
                      ? 'bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/20'
                      : 'bg-amber-500/20 text-amber-400 hover:bg-amber-500/20'
                  }
                >
                  {skill.status === 'published' ? '已发布' : '草稿'}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              v{frontmatter.version} · {frontmatter.category}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleImport}>
            <Upload className="h-4 w-4 mr-2" />
            导入
          </Button>
          <Button variant="outline" size="sm" onClick={handleExport}>
            <Download className="h-4 w-4 mr-2" />
            导出
          </Button>
          {!isNew && (
            <Button
              variant="outline"
              size="sm"
              className="text-red-400 hover:text-red-400"
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              删除
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => handleSave(false)}
            disabled={saving}
          >
            <Save className="h-4 w-4 mr-2" />
            保存草稿
          </Button>
          <Button size="sm" onClick={() => handleSave(true)} disabled={saving}>
            {saving ? '保存中...' : '发布'}
          </Button>
        </div>
      </div>

      {/* 主内容区 */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左侧：主编辑区 */}
        <div className="flex-1 flex flex-col overflow-hidden">
          <Tabs value={activeTab} onValueChange={setActiveTab} className="flex flex-col h-full">
            <div className="px-6 border-b">
              <TabsList className="mb-0 bg-transparent h-10 p-0 gap-6">
                <TabsTrigger
                  value="content"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  <FileText className="h-4 w-4 mr-2" />
                  内容编辑
                </TabsTrigger>
                <TabsTrigger
                  value="settings"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  <Code className="h-4 w-4 mr-2" />
                  Frontmatter
                </TabsTrigger>
                <TabsTrigger
                  value="files"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  <Image className="h-4 w-4 mr-2" />
                  附属文件
                </TabsTrigger>
                <TabsTrigger
                  value="versions"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  <History className="h-4 w-4 mr-2" />
                  版本历史
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="content" className="flex-1 m-0 overflow-hidden">
              <div data-color-mode="dark" className="h-full">
                <MDEditor
                  value={content}
                  onChange={(val) => setContent(val || '')}
                  height="100%"
                  preview="live"
                />
              </div>
            </TabsContent>

            <TabsContent value="settings" className="flex-1 m-0 overflow-y-auto p-6">
              <Card className="max-w-2xl mx-auto">
                <CardHeader>
                  <CardTitle>技能元信息</CardTitle>
                  <CardDescription>
                    配置技能的基本信息，用于索引和引用
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-5">
                  <div className="space-y-2">
                    <Label>
                      技能名称 <span className="text-red-400">*</span>
                    </Label>
                    <Input
                      placeholder="my-awesome-skill"
                      value={frontmatter.name}
                      onChange={(e) =>
                        setFrontmatter({ ...frontmatter, name: e.target.value })
                      }
                      className={errors.name ? 'border-red-500' : ''}
                    />
                    {errors.name ? (
                      <p className="text-xs text-red-400 flex items-center gap-1">
                        <X className="h-3 w-3" />
                        {errors.name}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        小写字母、数字和连字符，3-50 字符，与目录名一致
                      </p>
                    )}
                  </div>

                  <div className="space-y-2">
                    <Label>
                      描述 <span className="text-red-400">*</span>
                    </Label>
                    <Textarea
                      placeholder="简要描述技能的功能和用途..."
                      rows={3}
                      value={frontmatter.description}
                      onChange={(e) =>
                        setFrontmatter({ ...frontmatter, description: e.target.value })
                      }
                      className={errors.description ? 'border-red-500' : ''}
                    />
                    {errors.description ? (
                      <p className="text-xs text-red-400 flex items-center gap-1">
                        <X className="h-3 w-3" />
                        {errors.description}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {frontmatter.description.length}/500 字符
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>版本号</Label>
                      <Input
                        placeholder="1.0.0"
                        value={frontmatter.version}
                        onChange={(e) =>
                          setFrontmatter({ ...frontmatter, version: e.target.value })
                        }
                      />
                      <p className="text-xs text-muted-foreground">遵循 SemVer 规范</p>
                    </div>
                    <div className="space-y-2">
                      <Label>作者</Label>
                      <Input
                        placeholder="author-name"
                        value={frontmatter.author}
                        onChange={(e) =>
                          setFrontmatter({ ...frontmatter, author: e.target.value })
                        }
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label>分类</Label>
                    <select
                      className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      value={frontmatter.category}
                      onChange={(e) =>
                        setFrontmatter({ ...frontmatter, category: e.target.value })
                      }
                    >
                      <option value="development">开发</option>
                      <option value="data">数据</option>
                      <option value="business">业务</option>
                      <option value="language">语言</option>
                      <option value="marketing">营销</option>
                    </select>
                  </div>

                  <div className="space-y-2">
                    <Label>标签</Label>
                    <Input
                      placeholder="tag1, tag2, tag3"
                      value={frontmatter.tags}
                      onChange={(e) =>
                        setFrontmatter({ ...frontmatter, tags: e.target.value })
                      }
                    />
                    <p className="text-xs text-muted-foreground">多个标签用逗号分隔</p>
                  </div>

                  <Separator />

                  <div className="flex items-center justify-between rounded-lg border p-4">
                    <div>
                      <p className="text-sm font-medium">发布状态</p>
                      <p className="text-xs text-muted-foreground">
                        发布后可被其他模块引用
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-muted-foreground">草稿</span>
                      <Switch
                        checked={skill?.status === 'published'}
                        onCheckedChange={(v) =>
                          setSkill((prev) =>
                            prev ? { ...prev, status: v ? 'published' : 'draft' } : prev
                          )
                        }
                      />
                      <span className="text-sm">发布</span>
                    </div>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="files" className="flex-1 m-0 overflow-y-auto p-6">
              <div className="max-w-4xl mx-auto space-y-6">
                <FileSection
                  title="参考文档 (references)"
                  icon={<FileText className="h-4 w-4" />}
                  files={skill?.references || []}
                />
                <FileSection
                  title="脚本文件 (scripts)"
                  icon={<Code className="h-4 w-4" />}
                  files={skill?.scripts || []}
                />
                <FileSection
                  title="资源文件 (assets)"
                  icon={<Image className="h-4 w-4" />}
                  files={skill?.assets || []}
                />
              </div>
            </TabsContent>

            <TabsContent value="versions" className="flex-1 m-0 overflow-hidden">
              <ScrollArea className="h-full">
                <div className="max-w-2xl mx-auto p-6">
                  <div className="space-y-4">
                    {versions.map((v, idx) => (
                      <div
                        key={v.version}
                        className={`relative pl-8 pb-6 ${idx === versions.length - 1 ? '' : 'border-l border-border'} ml-3`}
                      >
                        <div className="absolute left-0 top-0 -translate-x-1/2 w-6 h-6 rounded-full bg-blue-500/20 border-2 border-blue-500 flex items-center justify-center">
                          {idx === 0 ? (
                            <Check className="h-3 w-3 text-blue-400" />
                          ) : (
                            <div className="w-2 h-2 rounded-full bg-muted-foreground" />
                          )}
                        </div>
                        <div className="flex items-center gap-3 mb-1">
                          <span className="font-mono font-semibold">v{v.version}</span>
                          {idx === 0 && (
                            <Badge className="bg-blue-500/20 text-blue-400 hover:bg-blue-500/20">
                              当前
                            </Badge>
                          )}
                        </div>
                        <p className="text-sm text-muted-foreground mb-2">
                          {v.changelog}
                        </p>
                        <div className="flex items-center gap-4 text-xs text-muted-foreground">
                          <span>作者: {v.author}</span>
                          <span className="flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            {new Date(v.created_at).toLocaleString('zh-CN')}
                          </span>
                          {idx !== 0 && (
                            <Button variant="ghost" size="sm" className="h-6 px-2 text-xs">
                              回滚到此版本
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </div>
      </div>

      {/* 删除确认对话框 */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-400" />
              删除技能
            </AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除技能「{frontmatter.name}」吗？
              <div className="mt-2 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20">
                <p className="text-sm text-amber-400 flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4" />
                  该技能被 2 个工作流和 1 个 Agent 引用
                </p>
                <ul className="mt-2 text-xs text-muted-foreground space-y-1">
                  <li>• workflow-001 - 客户服务工作流</li>
                  <li>• workflow-003 - 数据分析流程</li>
                  <li>• agent-003 - 客服助手</li>
                </ul>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-500 hover:bg-red-600"
              onClick={handleDelete}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function FileSection({
  title,
  icon,
  files,
}: {
  title: string;
  icon: React.ReactNode;
  files: { name: string; size: number; updated_at: string }[];
}) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm flex items-center gap-2">
            {icon}
            {title}
          </CardTitle>
          <Button variant="outline" size="sm">
            <Upload className="h-3 w-3 mr-2" />
            上传文件
          </Button>
        </div>
        <CardDescription className="text-xs">单个文件不超过 10MB</CardDescription>
      </CardHeader>
      <CardContent>
        {files.length === 0 ? (
          <div className="text-center py-6 text-sm text-muted-foreground">
            暂无文件
          </div>
        ) : (
          <div className="space-y-2">
            {files.map((f) => (
              <div
                key={f.name}
                className="flex items-center gap-3 p-3 rounded-lg border hover:bg-muted/50 transition-colors group"
              >
                {icon}
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{f.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {(f.size / 1024).toFixed(1)} KB ·{' '}
                    {new Date(f.updated_at).toLocaleDateString('zh-CN')}
                  </p>
                </div>
                <div className="opacity-0 group-hover:opacity-100 transition-opacity flex gap-1">
                  <Button variant="ghost" size="icon" className="h-8 w-8">
                    <Code className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-red-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
