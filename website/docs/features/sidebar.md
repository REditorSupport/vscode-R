# Sidebar user interface

The sidebar contains a workspace viewer and help pages viewer.

<img width="1791" alt="workspace" src="https://user-images.githubusercontent.com/4662568/122624265-f3164f80-d0d1-11eb-8801-9d5fe2ce930f.png">

## Workspace viewer

The workspace viewer displays the information of the objects in the global
environment of the attached R session.

Objects could be viewed (sending `View(obj)` to the terminal) or removed
(sending `rm(...)` to the terminal).

Lists, environments, pairlists, S4 and R6 objects, and data frames can be
expanded recursively. Large objects load 500 items at a time; select the `...`
row to load the next group.

A variable that cannot be read is shown as `(unavailable)`. It can be removed but
not viewed until you assign a readable value to it.

Refreshing the workspace viewer evaluates delayed assignments, such as those
created by `delayedAssign()`. If the evaluation fails, later refreshes try again,
and R may warn about `restarting interrupted promise evaluation`. With
`options(warn = 2)`, the variable may keep failing with
`promise already under evaluation` even after the cause is fixed. Assign the
variable again to recover it.

When arrow or polars is loaded, the workspace viewer shows the table dimensions
these objects already store, such as `FileSystemDataset: ? x 3`, without
scanning data or resolving a schema. Before requesting dimensions, it checks the
global environment for names of potential methods such as `dim.Table` or
`$.Table`. If any of these names are bound or the check fails, it shows only the
class. The check does not cover other environments or other calls made inside
package methods. During automatic refresh, looking up a method such as
`names.Schema` inside a package method can trigger an active binding, even in the
global environment.

<img width="314" alt="workspace viewer" src="https://user-images.githubusercontent.com/4662568/122624302-2b1d9280-d0d2-11eb-9d7b-9e7291748d84.png">

## Help pages viewer

The help pages viewer lists several options to work with help pages, topics, and
packages.

<img width="316" alt="help pages viewer" src="https://user-images.githubusercontent.com/4662568/122624322-3f618f80-d0d2-11eb-9113-b524af861039.png">

## Package management

In the help pages viewer, one can also install and remove packages. In the
viewer, pressing any key will trigger the search mode so that one can easily
find a package by name.

<img width="604" alt="install package" src="https://user-images.githubusercontent.com/4662568/122624375-746de200-d0d2-11eb-9d95-d30e76bccea9.png">
