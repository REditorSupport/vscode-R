# A name suggested for `$` need not denote the value returned by `[[`.
local({
  complete <- function(obj, trigger) {
    assign("sess_members_obj", obj, envir = .GlobalEnv)
    sess:::handle_complete("sess_members_obj", trigger)
  }
  unknown <- function(name) {
    list(name = name, type = "unknown", str = "")
  }
  masked <- c("sess_members_obj", "$.sess_members", "[[.sess_members", ".DollarNames.sess_members")
  saved <- mget(intersect(masked, ls(.GlobalEnv, all.names = TRUE)), envir = .GlobalEnv)
  on.exit({
    rm(list = intersect(masked, ls(.GlobalEnv, all.names = TRUE)), envir = .GlobalEnv)
    list2env(saved, envir = .GlobalEnv)
  })

  # A method and a column can share a name. Neither accessor should run to
  # populate the list, even when one accessor would have returned a value.
  reads <- 0L
  assign(
    "$.sess_members",
    function(x, name) {
      reads <<- reads + 1L
      function() NULL
    },
    envir = .GlobalEnv
  )
  assign(
    "[[.sess_members",
    function(x, name) {
      reads <<- reads + 1L
      if (name == "broken") {
        stop("column lookup failed")
      }
      .subset2(x, name)
    },
    envir = .GlobalEnv
  )
  assign(
    ".DollarNames.sess_members",
    function(x, pattern = "") c("select", "virtual", "broken", "select", "", NA_character_),
    envir = .GlobalEnv
  )
  obj <- structure(list(select = 1L), class = "sess_members")
  expected <- list(unknown("select"), unknown("virtual"), unknown("broken"))
  expect_identical(complete(obj, "$"), expected)
  # A custom `$` can also override an existing environment binding.
  custom_env <- list2env(list(select = 2L))
  class(custom_env) <- "sess_members"
  expect_identical(complete(custom_env, "$"), expected)
  args <- '{"expr":"sess_members_obj","trigger":"$"}'
  via_arf <- sess:::inspection_call("completion", args)
  expect_identical(jsonlite::fromJSON(via_arf, simplifyVector = FALSE)$result, expected)
  expect_identical(reads, 0L)

  # utils registers $.person in the S3 table. The stored entry is a list
  # even though the accessor returns the person's given name.
  person <- utils::person("Jane", "Doe")
  names(person) <- "given"
  expect_identical(person$given, "Jane")
  expect_identical(complete(person, "$"), list(unknown("given")))

  # Simple containers keep real types, including a known NULL. Duplicate
  # names refer to the first match. Unnamed entries cannot be accessed by $.
  duplicate <- structure(list(identity, NULL, 42, 1), names = c("f", "n", "", "f"))
  expect_identical(
    complete(duplicate, "$"),
    list(
      list(name = "f", type = "closure", str = "function"),
      list(name = "n", type = "NULL", str = "NULL")
    )
  )
  expect_identical(
    complete(data.frame(x = 1L), "$"),
    list(list(name = "x", type = "integer", str = "integer"))
  )

  # Listing an environment must not run active bindings or force promises.
  env <- list2env(list(f = identity))
  makeActiveBinding(
    "active",
    function() {
      reads <<- reads + 1L
      stop("getter failed")
    },
    env
  )
  delayedAssign(
    "lazy",
    {
      reads <<- reads + 1L
      stop("promise forced")
    },
    assign.env = env
  )
  # A literal promise looks just like an ordinary value to substitute().
  delayedAssign("literal", 42L, assign.env = env)
  members <- complete(env, "$")
  names(members) <- vapply(members, `[[`, "", "name")
  expect_identical(members$f, list(name = "f", type = "closure", str = "function"))
  expect_identical(members$active, unknown("active"))
  expect_identical(members$lazy, unknown("lazy"))
  expect_identical(members$literal, list(name = "literal", type = "integer", str = "integer"))
  expect_identical(reads, 0L)

  # substitute() leaves ordinary .GlobalEnv bindings as symbols.
  globals <- sess:::handle_complete(".GlobalEnv", "$")
  names(globals) <- vapply(globals, `[[`, "", "name")
  expect_identical(globals$sess_members_obj, unknown("sess_members_obj"))

  if (requireNamespace("R6", quietly = TRUE)) {
    Counter <- R6::R6Class(
      "SessCounter",
      public = list(add = function() NULL),
      active = list(
        value = function() {
          reads <<- reads + 1L
          1L
        }
      )
    )
    members <- complete(Counter$new(), "$")
    names(members) <- vapply(members, `[[`, "", "name")
    expect_identical(members$add$type, "closure")
    expect_identical(members$value, unknown("value"))
    expect_identical(reads, 0L)
  }

  if (requireNamespace("S7", quietly = TRUE)) {
    Point <- S7::new_class(
      "SessPoint",
      properties = list(
        x = S7::class_double,
        twice = S7::new_property(
          S7::class_double,
          getter = function(self) {
            reads <<- reads + 1L
            self@x * 2
          }
        )
      )
    )
    expect_identical(complete(Point(x = 1), "@"), list(unknown("x"), unknown("twice")))
    expect_identical(reads, 0L)
  }
})
