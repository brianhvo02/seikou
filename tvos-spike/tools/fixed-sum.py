# SPDX-License-Identifier: LGPL-3.0-or-later
# python3 -I fixed-sum.py <log>...: a line a run: animated drawings by gap, Java a drawing, and each key's on-time share.
# Java a drawing repeats within a few percent between runs; the on-time share does not (38 to 57% over three runs).
import re, sys
for f in sys.argv[1:]:
    t=[0,0,0,0]; n=0; jv=[]; ins=[]; per=[]
    for l in open(f, errors='replace'):
        m=re.search(r'BD-J drawings after (\S+): (\d+); gaps up to 20 ms (\d+), to 40 ms (\d+), to 100 ms (\d+), longer (\d+)', l)
        if m:
            c=int(m[2]); per.append(f'{m[1]}:{m[3]}/{c}')
            if c>=5:
                n+=c
                for i in range(4): t[i]+=int(m[3+i])
        m=re.search(r'BD-J split after \S+ \(ms a drawing, (\d+) drawings.*?Java ([\d.]+) \(inside the loop ([\d.]+)', l)
        if m and int(m[1])>=5: jv.append((float(m[2]),int(m[1]))); ins.append((float(m[3]),int(m[1])))
    w=lambda v: sum(a*b for a,b in v)/max(sum(b for _,b in v),1)
    print(f.split('/')[-1], f'frames {n} on time {t[0]} ({100*t[0]/max(n,1):.0f}%) late1 {t[1]} 41-100 {t[2]} >100 {t[3]} | Java {w(jv):.1f} inside {w(ins):.1f} ms/drawing |', ' '.join(per))
