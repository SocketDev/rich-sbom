use crate::work::Done;

pub struct Lists {
    pub start: Vec<i32>,
    pub targets: Vec<i32>,
}

impl Default for Lists {
    fn default() -> Self {
        Lists {
            start: vec![0],
            targets: Vec::new(),
        }
    }
}

impl Lists {
    pub fn of(&self, at: i32) -> &[i32] {
        let Ok(at) = usize::try_from(at) else {
            return &[];
        };
        let from = self.start.get(at).copied().unwrap_or(0) as usize;
        let to = self.start.get(at + 1).copied().unwrap_or(0) as usize;
        self.targets.get(from..to).unwrap_or(&[])
    }

    pub fn count(&self) -> usize {
        self.start.len().saturating_sub(1)
    }
}

/// What a walk over a graph pays before it does the work: a unit per node,
/// and per edge as it enters the node the edge leaves; and the bytes of its
/// scratch before they are made.
pub trait Pacer {
    fn pay(&mut self, units: usize) -> Done<()>;

    fn take(&mut self, bytes: usize) -> Done<()>;

    /// Room for one entry more in `list`.
    fn room(&mut self, list: &mut Vec<i32>) -> Done<()>;
}

/// A walk no budget meters.
pub struct Unpaced;

impl Pacer for Unpaced {
    fn pay(&mut self, _: usize) -> Done<()> {
        Ok(())
    }

    fn take(&mut self, _: usize) -> Done<()> {
        Ok(())
    }

    fn room(&mut self, _: &mut Vec<i32>) -> Done<()> {
        Ok(())
    }
}

pub fn for_each_strongly_connected(edges: &Lists, visit: &mut dyn FnMut(&mut Vec<i32>)) {
    let unpaced = try_for_each_strongly_connected(edges, &mut Unpaced, &mut |_, members| {
        visit(members);
        Ok(())
    });
    unpaced.expect("an unpaced walk never fails");
}

/// The bytes a walk over `size` nodes takes before it grows its stacks.
fn strongly_connected_scratch(size: usize) -> usize {
    size * (2 * size_of::<i32>() + size_of::<bool>())
}

// No recursion, as a walk can be deeper than the call stack allows. Each
// component comes after every component it reaches.
pub fn try_for_each_strongly_connected<P: Pacer>(
    edges: &Lists,
    pacer: &mut P,
    visit: &mut dyn FnMut(&mut P, &mut Vec<i32>) -> Done<()>,
) -> Done<()> {
    let size = edges.count();
    pacer.take(strongly_connected_scratch(size))?;
    let mut order = vec![-1i32; size];
    let mut low = vec![0i32; size];
    let mut open = vec![false; size];
    let mut stack: Vec<i32> = Vec::new();
    let mut path: Vec<i32> = Vec::new();
    let mut next_edge: Vec<i32> = Vec::new();
    let mut visited = 0;
    let enter = |pacer: &mut P,
                 node: i32,
                 order: &mut Vec<i32>,
                 low: &mut Vec<i32>,
                 open: &mut Vec<bool>,
                 stack: &mut Vec<i32>,
                 path: &mut Vec<i32>,
                 next_edge: &mut Vec<i32>,
                 visited: &mut i32|
     -> Done<()> {
        let node_at = node as usize;
        pacer.pay(1 + (edges.start[node_at + 1] - edges.start[node_at]) as usize)?;
        pacer.room(stack)?;
        pacer.room(path)?;
        pacer.room(next_edge)?;
        order[node as usize] = *visited;
        low[node as usize] = *visited;
        *visited += 1;
        stack.push(node);
        open[node as usize] = true;
        path.push(node);
        next_edge.push(edges.start[node as usize]);
        Ok(())
    };
    let mut members = Vec::new();
    for root in 0..size as i32 {
        if order[root as usize] != -1 {
            continue;
        }
        enter(
            pacer,
            root,
            &mut order,
            &mut low,
            &mut open,
            &mut stack,
            &mut path,
            &mut next_edge,
            &mut visited,
        )?;
        while let Some(&node) = path.last() {
            let depth = path.len() - 1;
            let edge = next_edge[depth];
            if edge < edges.start[node as usize + 1] {
                next_edge[depth] = edge + 1;
                let target = edges.targets[edge as usize];
                if order[target as usize] == -1 {
                    enter(
                        pacer,
                        target,
                        &mut order,
                        &mut low,
                        &mut open,
                        &mut stack,
                        &mut path,
                        &mut next_edge,
                        &mut visited,
                    )?;
                } else if open[target as usize] {
                    low[node as usize] = low[node as usize].min(order[target as usize]);
                }
                continue;
            }
            path.pop();
            next_edge.pop();
            if let Some(&parent) = path.last() {
                low[parent as usize] = low[parent as usize].min(low[node as usize]);
            }
            if low[node as usize] == order[node as usize] {
                members.clear();
                loop {
                    let member = stack.pop().unwrap_or(node);
                    open[member as usize] = false;
                    pacer.room(&mut members)?;
                    members.push(member);
                    if member == node {
                        break;
                    }
                }
                members.sort_unstable();
                visit(pacer, &mut members)?;
            }
        }
    }
    Ok(())
}
