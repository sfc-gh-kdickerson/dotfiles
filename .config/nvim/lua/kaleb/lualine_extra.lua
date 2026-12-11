return function(P, accent)
  return {
    function()
      return require("kaleb.metals").status()
    end,
    icon = { "", color = accent(P.peach) },
  }
end
