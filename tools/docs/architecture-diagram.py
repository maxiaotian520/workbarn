"""Generates docs/images/architecture.svg and architecture.zh-CN.svg (the README diagram).

    python tools/docs/architecture-diagram.py docs/images
"""
import sys
FONT='Segoe UI, Microsoft YaHei, PingFang SC, Helvetica Neue, Arial, sans-serif'
RED='#b23a2e'; DARK='#2b1b17'; BROWN='#6b4a42'; CREAM='#fff6e5'; SAND='#f3e3c7'; WHITE='#ffffff'
T={
 'en':dict(aria='How Workbarn fits together',you='You',desk='Workbarn desktop app',desksub='Electron + React',
   ui='Interface',ui1='Chat · Projects · Teams',ui2='Messages · Fleet · Apps',ui3='Settings',
   svc='Local services',svc1='Memory and archive',svc2='Browser · MCP hub',svc3='Task follow-up · Voice',
   con='Connectors',opt='optional',con1='Gmail · Outlook · Teams',con2='WhatsApp',con3='You confirm every send',
   fl='Fleet ships',fl1='Your other Windows PCs',fl2='TLS · approval levels',fl3='Audit log',
   core='workbarncore',coresub='Rust backend',core1='Agent sessions · Teams · Scheduled tasks · Database',
   data='data/ folder',data1='Conversations · Memory',data2='Settings · Backups',data3='Only on your disk',
   wk='Background workers',wk1='Archive · Memory distilling',wk2='Update checks',wk3='Node.js',
   ag='Your agent CLIs',agsub='your own sign-ins and subscriptions',a4='Other ACP',
   prov='AI providers · the CLIs talk to them directly, as in a terminal'),
 'zh':dict(aria='Workbarn 整体结构',you='你',desk='Workbarn 桌面应用',desksub='Electron + React',
   ui='界面',ui1='对话 · 项目 · 团队',ui2='消息 · 舰队 · 应用',ui3='设置',
   svc='本机服务',svc1='记忆和对话存档',svc2='浏览器 · MCP 中转站',svc3='任务管家 · 语音输入',
   con='连接程序',opt='可选',con1='Gmail · Outlook · Teams',con2='WhatsApp',con3='发出前都要你确认',
   fl='舰队子舰',fl1='你的其他 Windows 电脑',fl2='TLS 加密 · 分级审批',fl3='全部写审计日志',
   core='workbarncore',coresub='Rust 后端',core1='agent 会话 · 团队 · 定时任务 · 数据库',
   data='data/ 文件夹',data1='对话 · 记忆',data2='设置 · 备份',data3='只在你的硬盘上',
   wk='后台工作进程',wk1='存档 · 记忆提炼',wk2='更新检查',wk3='Node.js',
   ag='你的 agent CLI',agsub='用你自己的登录和订阅',a4='其他 ACP',
   prov='AI 服务商 · CLI 直接和它们通信，和在终端里用时一样'),
}
def esc(s): return s.replace('&','&amp;').replace('<','&lt;')
def text(x,y,s,size=20,fill=DARK,weight=400,anchor='middle'):
    return f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" fill="{fill}" text-anchor="{anchor}">{esc(s)}</text>'
def box(x,y,w,h,fill=WHITE,stroke=DARK,dash=False,rx=16,sw=2):
    d=' stroke-dasharray="8 6"' if dash else ''
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}"{d}/>'
def line(x1,y1,x2,y2,dash=False,both=True):
    d=' stroke-dasharray="6 5"' if dash else ''
    m=' marker-start="url(#a)"' if both else ''
    return f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{BROWN}" stroke-width="2.5"{d}{m} marker-end="url(#a)"/>'
def side(x,y,t,title,opt,l1,l2,l3,dash):
    o=[box(x,y,220,140,fill=CREAM if dash else SAND,stroke=BROWN,dash=dash)]
    o.append(text(x+110,y+34,title,21,DARK,700))
    if opt: o.append(text(x+110,y+56,f'({opt})',15,BROWN))
    yy=y+82 if opt else y+68
    for i,l in enumerate((l1,l2,l3)): o.append(text(x+110,yy+i*22,l,16,BROWN))
    return o
def build(lang):
    t=T[lang]; o=[]
    o.append(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 760" role="img" aria-label="{t["aria"]}" font-family="{FONT}">')
    o.append(f'<defs><marker id="a" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{BROWN}"/></marker></defs>')
    o.append(f'<rect width="1200" height="760" rx="24" fill="{CREAM}"/>')
    # you
    o.append(box(490,24,220,52,fill=DARK,stroke=DARK,rx=26)); o.append(text(600,58,t['you'],22,CREAM,700))
    o.append(line(600,78,600,108,both=False))
    # desktop
    o.append(box(300,110,600,222,stroke=RED,sw=3,rx=20))
    o.append(text(600,144,t['desk'],24,RED,700)); o.append(text(600,166,t['desksub'],15,BROWN))
    for bx,title,ls in ((322,t['ui'],(t['ui1'],t['ui2'],t['ui3'])),(612,t['svc'],(t['svc1'],t['svc2'],t['svc3']))):
        o.append(box(bx,180,266,134,fill=SAND,stroke=SAND,rx=12))
        o.append(text(bx+133,212,title,20,DARK,700))
        for i,l in enumerate(ls): o.append(text(bx+133,242+i*24,l,17,BROWN))
    o+=side(30,151,t,t['con'],t['opt'],t['con1'],t['con2'],t['con3'],True)
    o+=side(950,151,t,t['fl'],t['opt'],t['fl1'],t['fl2'],t['fl3'],True)
    o.append(line(252,221,298,221,dash=True)); o.append(line(902,221,948,221,dash=True))
    o.append(line(600,334,600,372))
    # core
    o.append(box(300,374,600,100,fill=RED,stroke=RED,rx=20))
    o.append(text(600,412,f"{t['core']} · {t['coresub']}",24,CREAM,700)); o.append(text(600,446,t['core1'],18,CREAM))
    o+=side(30,354,t,t['data'],None,t['data1'],t['data2'],t['data3'],False)
    o+=side(950,354,t,t['wk'],None,t['wk1'],t['wk2'],t['wk3'],False)
    o.append(line(252,424,298,424))
    # desktop app -> data (elbow) and desktop app <-> background workers (elbow)
    o.append(f'<path d="M298,318 H140 V350" fill="none" stroke="{BROWN}" stroke-width="2.5" marker-start="url(#a)" marker-end="url(#a)"/>')
    o.append(f'<path d="M902,318 H1060 V350" fill="none" stroke="{BROWN}" stroke-width="2.5" marker-start="url(#a)" marker-end="url(#a)"/>')
    o.append(line(600,476,600,512))
    # agents
    o.append(box(300,514,600,122,stroke=DARK,rx=20))
    o.append(text(600,546,t['ag'],22,DARK,700)); o.append(text(600,568,t['agsub'],15,BROWN))
    for i,n in enumerate(('Claude Code','Codex','Antigravity',t['a4'])):
        x=318+i*143
        o.append(box(x,584,135,38,fill=SAND,stroke=SAND,rx=19)); o.append(text(x+67.5,609,n,17,DARK,600))
    o.append(line(600,638,600,676,dash=True))
    o.append(box(240,678,720,50,fill=CREAM,stroke=BROWN,dash=True,rx=25)); o.append(text(600,709,t['prov'],17,BROWN))
    o.append('</svg>')
    return '\n'.join(o)+'\n'
out=sys.argv[1]
open(out+'/architecture.svg','w',encoding='utf-8').write(build('en'))
open(out+'/architecture.zh-CN.svg','w',encoding='utf-8').write(build('zh'))
